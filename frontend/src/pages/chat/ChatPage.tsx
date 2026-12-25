import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  FilePlus2,
  FolderGit2,
  GitBranchPlus,
  MoreHorizontal,
  Plus,
  SearchCode,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  attachAgentTurnStream,
  cancelAgentTurn,
  deleteChatAttachment,
  startAgentTurnDetached,
  streamAgentTurn,
  streamResumeAgentTurn,
  uploadChatAttachment,
  useAgentContextMeta,
  useAgentSkills,
  useChatSession,
  useChatSessions,
  useCompactChatSession,
  useCreateChatSession,
  useDeleteChatSession,
  useRenameChatSession,
  type AgentSkillSummary,
  type ChatActionCard,
  type ChatAttachment,
  type ChatMention,
  type ChatMessage,
  type ChatStep,
  type ChatTurnUsage,
  type StreamTurnHandlers,
} from "../../api/chat.ts";
import { ApiClientError } from "../../api/client.ts";
import {
  useApplyUserOnboarding,
  useBootstrapUserOnboarding,
  useLocalSettings,
  useTeamMode,
  type ManagedCliPermissionMode,
} from "../../api/local.ts";
import type { WorkerAgentId } from "../../api/workspace-artifacts.ts";
import { useAgentCheckpoints } from "../../api/xray.ts";
import { notify } from "../../components/Ui.tsx";
import { buildChatHandoffState, type ChatHandoffState } from "../../lib/agent-handoff.ts";
import {
  clearChatDraft,
  clearSessionRunning,
  clearSessionUnreadCompleted,
  EMPTY_CHAT_DRAFT,
  ensureChatTab,
  hasDraftContent,
  markSessionRunning,
  NEW_CHAT_DRAFT_KEY,
  removeChatTab,
  replaceChatTab,
  setChatDraft,
  setLastActiveSession,
  transferRunningSession,
  updateLastActiveSessionTitle,
  useChatWorkspaceState,
} from "../../lib/chat-draft-store.ts";
import { dispatchClientUiEffects } from "../../lib/client-effects.ts";
import { ensureMentionsInText, tokenizeTextWithMentions } from "../../lib/inline-mentions.ts";
import {
  claimPasteEvent,
  extractImagesFromClipboard,
  MAX_CHAT_IMAGES,
  prepareImageForUpload,
} from "../../lib/chat-image-upload.ts";
import { AppShell } from "../../components/AppShell.tsx";
import { FloatingCommandDock } from "../../components/FloatingCommandDock.tsx";
import {
  SessionRunningSpinner,
  useRunningChatSessions,
} from "../../components/SessionRunningIndicator.tsx";
import { buildContextUsageSnapshot } from "../../lib/context-usage.ts";
import { extractSessionArtifactEntities } from "../../lib/session-artifacts.ts";
import { ChatActionCardView, type CheckpointResumeRequest } from "./ChatActionCard.tsx";
import { ChatSessionArtifactsBar } from "./ChatSessionArtifactsBar.tsx";
import { MessageAttachmentGallery, type ComposerAttachmentItem } from "./ChatAttachmentStrip.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import {
  ChatContextUsageCard,
  ContextUsageReportModal,
  ContextUsageTrigger,
} from "./ChatContextUsage.tsx";
import { ChatImageLightbox } from "./ChatImageLightbox.tsx";
import { ChatMarkdown, CopyMessageButton } from "./ChatMarkdown.tsx";
import { ChatStepTimeline } from "./ChatStepTimeline.tsx";
import type { SubAgentInspectTarget } from "./ChatSubAgentCard.tsx";
import { SubAgentInspectorDrawer } from "./SubAgentInspectorDrawer.tsx";
import { AgentXRayDrawer } from "./xray/AgentXRayDrawer.tsx";

const XRAY_OPEN_STORAGE_KEY = "cwm.chat.xray.open";

function readInitialXRayOpen(): boolean {
  try {
    return window.localStorage?.getItem(XRAY_OPEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

const STARTER_PROMPTS: Array<{
  icon: typeof FilePlus2;
  title: string;
  desc: string;
  prompt: string;
  skillId?: string;
}> = [
  {
    icon: FilePlus2,
    title: "创建需求",
    desc: "自然语言描述目标与验收项，自动整理需求卡片",
    prompt:
      "帮我新建一个需求，编号 #35001，标题「订单限流策略」，验收项：支持动态调整限流阈值、触发限流时返回清晰提示",
  },
  {
    icon: FolderGit2,
    title: "需求生成 Workspace",
    desc: "根据已有需求自动生成本机或虚拟 Workspace",
    prompt: "帮我查看当前需求列表，并为其中一个需求生成本地 Workspace",
  },
  {
    icon: Calendar,
    title: "需求排期",
    desc: "自动预览版本号顺延变化，确认后安排发布日期",
    prompt: "帮我查一下当前待排期的需求，并预览安排到下周五的版本号变化",
  },
  {
    icon: SearchCode,
    title: "全链路代码检索",
    desc: "跨本机仓库追踪业务流转、接口契约与源码坐标",
    prompt: "帮我检索并梳理预包装商品在 ERP 系统中不同模块间的全链路流程",
    skillId: "code-search",
  },
  {
    icon: GitBranchPlus,
    title: "添加仓库",
    desc: "校验 HTTPS / SSH 仓库地址，可选登记后克隆到本机",
    prompt: "帮我查看当前已登记的仓库列表",
  },
];

type LiveDraft = {
  sessionId: string;
  isResume?: boolean;
  userMessageId?: string;
  userContent: string;
  userMentions: ChatMention[];
  userAttachments: ChatAttachment[];
  assistantContent: string;
  steps: ChatStep[];
  pendingProposals: Array<{
    intent: ChatActionCard["intent"];
    title: string;
    payload: Record<string, unknown>;
    preview: Record<string, unknown>;
  }>;
  error: string;
};

type PendingImageUpload =
  | {
      key: string;
      status: "uploading";
      previewUrl: string;
      filename: string;
      file: File;
    }
  | {
      key: string;
      status: "error";
      previewUrl: string;
      filename: string;
      error: string;
      file: File;
    };

type LocalOnboardingTurn = {
  userContent: string;
  loading: boolean;
  steps: ChatStep[];
  markdown: string;
  card: ChatActionCard | null;
  error: string;
  applying: boolean;
  applyError: string;
};

const TEAM_SYNC_STARTER: {
  icon: typeof FilePlus2;
  title: string;
  desc: string;
  prompt: string;
  skillId: string;
} = {
  icon: Users,
  title: "团队态势与碰撞雷达",
  desc: "零 AI 密钥秒出全队活跃需求、版本分工与跨人同仓碰撞",
  prompt: "",
  skillId: "team-sync",
};

export function ChatPage() {
  const { id: paramId = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const localSettings = useLocalSettings();
  const teamMode = useTeamMode();
  const teamEnabled = teamMode.enabled;
  const localTeam = teamMode;
  const bootstrapOnboarding = useBootstrapUserOnboarding();
  const applyOnboarding = useApplyUserOnboarding();
  const contextMeta = useAgentContextMeta(paramId);
  const skillsQuery = useAgentSkills();
  const sessionsQuery = useChatSessions();
  const sessionQuery = useChatSession(paramId);
  const createSession = useCreateChatSession();
  const compactSession = useCompactChatSession();
  const renameSession = useRenameChatSession();
  const deleteSession = useDeleteChatSession();

  const workspaceState = useChatWorkspaceState();
  const { runningIds, remoteById } = useRunningChatSessions();
  const draftKey = paramId || NEW_CHAT_DRAFT_KEY;
  const activeDraft = workspaceState.drafts[draftKey] ?? EMPTY_CHAT_DRAFT;
  const openTabs = workspaceState.openTabs;
  const input = activeDraft.input;
  const mentions = activeDraft.mentions;
  const draftAttachments = activeDraft.attachments ?? [];
  const workerAgents = activeDraft.workerAgents ?? [];
  const workerPermissionMode: ManagedCliPermissionMode = activeDraft.permissionMode ?? "edit";
  const workerAutoDispatch = Boolean(activeDraft.autoDispatch);
  const selectedSkill: AgentSkillSummary | null = useMemo(() => {
    if (!activeDraft.skillId) return null;
    return (skillsQuery.data?.items ?? []).find((item) => item.id === activeDraft.skillId) ?? null;
  }, [activeDraft.skillId, skillsQuery.data]);
  const [composerEditing, setComposerEditing] = useState(false);
  const [pendingUploadsByDraft, setPendingUploadsByDraft] = useState<
    Record<string, PendingImageUpload[]>
  >({});
  const [lightbox, setLightbox] = useState<{ images: ChatAttachment[]; index: number } | null>(
    null,
  );
  const uploadSeqRef = useRef(0);
  const objectUrlsRef = useRef(new Set<string>());
  const pendingUploads = pendingUploadsByDraft[draftKey] ?? [];
  const composerAttachments = useMemo<ComposerAttachmentItem[]>(
    () => [
      ...draftAttachments.map((attachment) => ({
        key: attachment.id,
        status: "ready" as const,
        attachment,
      })),
      ...pendingUploads.map((item) =>
        item.status === "uploading"
          ? {
              key: item.key,
              status: "uploading" as const,
              previewUrl: item.previewUrl,
              filename: item.filename,
            }
          : {
              key: item.key,
              status: "error" as const,
              previewUrl: item.previewUrl,
              filename: item.filename,
              error: item.error,
              file: item.file,
            },
      ),
    ],
    [draftAttachments, pendingUploads],
  );
  const [streaming, setStreaming] = useState(false);
  const [live, setLive] = useState<LiveDraft | null>(null);
  const [localOnboarding, setLocalOnboarding] = useState<LocalOnboardingTurn | null>(null);
  const autoOnboardingTriggeredRef = useRef(false);
  const onboardingSeqRef = useRef(0);
  const [liveSkillJob, setLiveSkillJob] = useState<{
    sessionId: string;
    jobId: string;
    skillId: string;
    longRunning: boolean;
  } | null>(null);
  const [liveUsage, setLiveUsage] = useState<ChatTurnUsage | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [xrayOpen, setXrayOpen] = useState<boolean>(readInitialXRayOpen);
  const [inspectedSubAgent, setInspectedSubAgent] = useState<SubAgentInspectTarget | null>(null);
  const [selectedXRayRunId, setSelectedXRayRunId] = useState("");
  const [liveXRayRun, setLiveXRayRun] = useState<{ sessionId: string; runId: string } | null>(null);
  const [focusXRayMessageId, setFocusXRayMessageId] = useState("");
  const [completedRemoteKey, setCompletedRemoteKey] = useState("");

  const abortRef = useRef<AbortController | null>(null);
  const streamSessionRef = useRef("");
  const streamTokenRef = useRef(0);
  const explicitCancelTokenRef = useRef(0);
  const attachedKeyRef = useRef("");
  const isMountedRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const shouldStickBottomRef = useRef(true);
  const topbarActionsRef = useRef<HTMLDivElement | null>(null);
  const [tabScrollState, setTabScrollState] = useState({ left: false, right: false });

  const syncTabScroll = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 2;
    const right = maxScroll > 2 && el.scrollLeft < maxScroll - 2;
    setTabScrollState((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  function scrollTabsBy(delta: number) {
    const el = tabsRef.current;
    if (!el) return;
    if (typeof el.scrollBy === "function") {
      el.scrollBy({ left: delta, behavior: "smooth" });
    } else {
      el.scrollLeft += delta;
    }
    syncTabScroll();
  }

  const rawRemoteRun = paramId ? (remoteById.get(paramId) ?? null) : null;
  const remoteRunKey = rawRemoteRun?.runId ? `${paramId}:${rawRemoteRun.runId}` : "";
  const activeRemoteRun = remoteRunKey && remoteRunKey === completedRemoteKey ? null : rawRemoteRun;
  const activeLive = live && live.sessionId === draftKey ? live : null;
  const activeStreaming = Boolean(
    streaming && (live?.sessionId === draftKey || streamSessionRef.current === draftKey),
  );
  const isSessionBusy = Boolean(activeStreaming || activeRemoteRun);
  const activeLiveSkillJob =
    liveSkillJob && liveSkillJob.sessionId === draftKey ? liveSkillJob : null;
  const activeLiveXRayRunId =
    liveXRayRun && liveXRayRun.sessionId === paramId ? liveXRayRun.runId : "";

  function setInput(next: string) {
    setChatDraft(draftKey, (prev) => ({ ...prev, input: next }));
  }

  function setMentions(next: ChatMention[]) {
    setChatDraft(draftKey, (prev) => ({ ...prev, mentions: next }));
  }

  function setSelectedSkill(skill: AgentSkillSummary | null) {
    setChatDraft(draftKey, (prev) => ({ ...prev, skillId: skill?.id || "" }));
  }

  function setWorkerRouting(next: {
    agents: WorkerAgentId[];
    permissionMode: ManagedCliPermissionMode;
    autoDispatch: boolean;
  }) {
    setChatDraft(draftKey, (prev) => ({
      ...prev,
      workerAgents: next.agents,
      permissionMode: next.permissionMode,
      autoDispatch: next.autoDispatch,
    }));
  }

  const revokePreviewUrl = useCallback((url: string) => {
    if (!url || !objectUrlsRef.current.has(url)) return;
    objectUrlsRef.current.delete(url);
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  }, []);

  const runSingleImageUpload = useCallback(
    async (
      targetKey: string,
      uploadKey: string,
      file: File,
      previewUrl: string,
      targetSessionId: string,
    ) => {
      try {
        const prepared = await prepareImageForUpload(file);
        const uploaded = await uploadChatAttachment(prepared.blob, {
          filename: prepared.filename,
          mimeType: prepared.mimeType,
          sessionId: targetSessionId || undefined,
        });
        revokePreviewUrl(previewUrl);
        if (!isMountedRef.current) return;
        setPendingUploadsByDraft((prev) => {
          const list = prev[targetKey] ?? [];
          const nextList = list.filter((entry) => entry.key !== uploadKey);
          if (nextList.length === list.length) return prev;
          return { ...prev, [targetKey]: nextList };
        });
        setChatDraft(targetKey, (prev) => {
          const current = prev.attachments ?? [];
          if (current.some((att) => att.id === uploaded.id)) return prev;
          return { ...prev, attachments: [...current, uploaded].slice(0, MAX_CHAT_IMAGES) };
        });
      } catch (failure) {
        if (!isMountedRef.current) return;
        const message =
          failure instanceof ApiClientError
            ? failure.message
            : failure instanceof Error
              ? failure.message
              : "图片上传失败";
        setPendingUploadsByDraft((prev) => ({
          ...prev,
          [targetKey]: (prev[targetKey] ?? []).map((entry) =>
            entry.key === uploadKey
              ? {
                  key: entry.key,
                  status: "error" as const,
                  previewUrl: entry.previewUrl,
                  filename: entry.filename,
                  error: message,
                  file: entry.file,
                }
              : entry,
          ),
        }));
      }
    },
    [revokePreviewUrl],
  );

  const handleAddFiles = useCallback(
    (files: File[], rejectedCount = 0) => {
      if (rejectedCount > 0) {
        notify(
          "仅支持 PNG、JPEG、WebP、GIF 格式图片，已忽略不支持的文件",
          "warning",
          "chat-img-type",
        );
      }
      if (!files.length) return;
      const existingCount = draftAttachments.length + pendingUploads.length;
      const remaining = Math.max(0, MAX_CHAT_IMAGES - existingCount);
      if (remaining === 0) {
        notify(`单条消息最多附加 ${MAX_CHAT_IMAGES} 张图片`, "warning", "chat-img-limit");
        return;
      }
      if (files.length > remaining) {
        notify(
          `单条消息最多附加 ${MAX_CHAT_IMAGES} 张图片，已忽略超出部分`,
          "warning",
          "chat-img-limit",
        );
      }
      const accepted = files.slice(0, remaining);
      const targetKey = draftKey;
      const targetSessionId = paramId;
      const newPending: PendingImageUpload[] = accepted.map((file) => {
        uploadSeqRef.current += 1;
        const previewUrl =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : "";
        if (previewUrl) objectUrlsRef.current.add(previewUrl);
        return {
          key: `pending-${uploadSeqRef.current}`,
          status: "uploading" as const,
          previewUrl,
          filename: file.name || "screenshot.png",
          file,
        };
      });
      setPendingUploadsByDraft((prev) => ({
        ...prev,
        [targetKey]: [...(prev[targetKey] ?? []), ...newPending],
      }));
      for (const item of newPending) {
        void runSingleImageUpload(targetKey, item.key, item.file, item.previewUrl, targetSessionId);
      }
    },
    [draftAttachments.length, draftKey, paramId, pendingUploads.length, runSingleImageUpload],
  );

  const handleRemoveAttachment = useCallback(
    (key: string) => {
      const pendingHit = pendingUploads.find((item) => item.key === key);
      if (pendingHit) {
        revokePreviewUrl(pendingHit.previewUrl);
        setPendingUploadsByDraft((prev) => ({
          ...prev,
          [draftKey]: (prev[draftKey] ?? []).filter((item) => item.key !== key),
        }));
        return;
      }
      setChatDraft(draftKey, (prev) => ({
        ...prev,
        attachments: (prev.attachments ?? []).filter((item) => item.id !== key),
      }));
      void deleteChatAttachment(key).catch(() => undefined);
    },
    [draftKey, pendingUploads, revokePreviewUrl],
  );

  const handleRetryAttachment = useCallback(
    (key: string) => {
      const failedItem = pendingUploads.find((item) => item.key === key && item.status === "error");
      if (!failedItem) return;
      setPendingUploadsByDraft((prev) => ({
        ...prev,
        [draftKey]: (prev[draftKey] ?? []).map((entry) =>
          entry.key === key
            ? {
                key: entry.key,
                status: "uploading" as const,
                previewUrl: entry.previewUrl,
                filename: entry.filename,
                file: entry.file,
              }
            : entry,
        ),
      }));
      void runSingleImageUpload(
        draftKey,
        failedItem.key,
        failedItem.file,
        failedItem.previewUrl,
        paramId,
      );
    },
    [draftKey, paramId, pendingUploads, runSingleImageUpload],
  );

  const handlePreviewAttachment = useCallback((images: ChatAttachment[], index: number) => {
    if (!images.length) return;
    setLightbox({ images, index });
  }, []);

  useEffect(() => {
    if (paramId) {
      ensureChatTab(paramId);
      clearSessionUnreadCompleted(paramId);
    }
  }, [paramId]);

  const detachCurrentStream = useCallback(() => {
    streamTokenRef.current += 1;
    const prev = abortRef.current;
    abortRef.current = null;
    streamSessionRef.current = "";
    attachedKeyRef.current = "";
    prev?.abort();
    setStreaming(false);
    setLive(null);
    setLiveSkillJob(null);
    setLiveXRayRun(null);
  }, []);

  useEffect(() => {
    setHistoryOpen(false);
    setMenuOpen(false);
    setRenaming(false);
    setInspectedSubAgent(null);
    const sameActiveStream = streamSessionRef.current === (paramId || NEW_CHAT_DRAFT_KEY);
    if (!sameActiveStream) {
      setLiveUsage(null);
      setSelectedXRayRunId("");
      setFocusXRayMessageId("");
    }
    shouldStickBottomRef.current = true;
  }, [paramId, location.key]);

  useEffect(() => {
    const currentKey = paramId || NEW_CHAT_DRAFT_KEY;
    if (streamSessionRef.current && streamSessionRef.current !== currentKey) {
      detachCurrentStream();
    } else if (
      !streamSessionRef.current &&
      attachedKeyRef.current &&
      !attachedKeyRef.current.startsWith(`${currentKey}:`)
    ) {
      attachedKeyRef.current = "";
    }
  }, [paramId, detachCurrentStream]);

  useEffect(() => {
    if (completedRemoteKey && remoteRunKey !== completedRemoteKey) {
      setCompletedRemoteKey("");
    }
  }, [completedRemoteKey, remoteRunKey]);

  useEffect(() => {
    isMountedRef.current = true;
    const urls = objectUrlsRef.current;
    return () => {
      isMountedRef.current = false;
      streamTokenRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      streamSessionRef.current = "";
      attachedKeyRef.current = "";
      for (const url of urls) {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(url);
        }
      }
      urls.clear();
    };
  }, []);

  useEffect(() => {
    if (reportOpen || lightbox) return;
    const isEditableElement = (el: HTMLElement | null) =>
      Boolean(
        el &&
        (el.tagName === "TEXTAREA" ||
          el.tagName === "INPUT" ||
          el.isContentEditable ||
          el.closest("textarea, input, [contenteditable]")),
      );
    const onWindowPaste = (event: globalThis.ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      const activeEl = document.activeElement as HTMLElement | null;
      if (isEditableElement(target) || isEditableElement(activeEl)) {
        return;
      }
      if (!claimPasteEvent(event)) {
        return;
      }
      const { files, rejectedCount, shouldPreventDefaultText } = extractImagesFromClipboard(
        event.clipboardData,
      );
      if (files.length > 0) {
        if (shouldPreventDefaultText) event.preventDefault();
        handleAddFiles(files, rejectedCount);
        const composerTextarea =
          document.querySelector<HTMLTextAreaElement>("#chat-composer textarea");
        composerTextarea?.focus();
      } else if (rejectedCount > 0) {
        handleAddFiles([], rejectedCount);
      }
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [handleAddFiles, lightbox, reportOpen]);

  useEffect(() => {
    if (!historyOpen && !menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (topbarActionsRef.current && !topbarActionsRef.current.contains(event.target as Node)) {
        setHistoryOpen(false);
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHistoryOpen(false);
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [historyOpen, menuOpen]);

  function updateXRayOpen(next: boolean) {
    if (next) setInspectedSubAgent(null);
    setXrayOpen(next);
    try {
      window.localStorage?.setItem(XRAY_OPEN_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }

  const handleInspectSubAgent = useCallback((target: SubAgentInspectTarget) => {
    setXrayOpen(false);
    try {
      window.localStorage?.setItem(XRAY_OPEN_STORAGE_KEY, "0");
    } catch {
      // ignore storage errors
    }
    setInspectedSubAgent(target);
  }, []);

  const startLocalConfigUserTurn = useCallback(
    async (userMessage = "/config-user") => {
      const seq = ++onboardingSeqRef.current;
      const nowIso = new Date().toISOString();
      setLocalOnboarding({
        userContent: userMessage || "/config-user",
        loading: true,
        steps: [
          {
            id: "step-config-user-loading",
            kind: "tool",
            title: "探测本机成员身份与共享服务端",
            subtitle: "Team Identity",
            tool_name: "probe_local_identity",
            duration_ms: 0,
            status: "running",
            summary: "正在自动读取本机配置并测试服务端连接…",
            detail: "",
          },
        ],
        markdown: "",
        card: null,
        error: "",
        applying: false,
        applyError: "",
      });
      try {
        const res = await bootstrapOnboarding.mutateAsync({ userMessage });
        if (!isMountedRef.current || onboardingSeqRef.current !== seq) return;
        const card: ChatActionCard = {
          id: `local-config-user-${seq}`,
          session_id: "",
          message_id: `local-config-user-msg-${seq}`,
          intent: "configure_user",
          title: res.proposal.title,
          status: "pending",
          payload: res.proposal.payload,
          preview: res.proposal.preview,
          result: {},
          error_message: "",
          created_at: nowIso,
          updated_at: nowIso,
        };
        setLocalOnboarding({
          userContent: userMessage || "/config-user",
          loading: false,
          steps: res.steps,
          markdown: res.markdown,
          card,
          error: "",
          applying: false,
          applyError: "",
        });
      } catch (failure) {
        if (!isMountedRef.current || onboardingSeqRef.current !== seq) return;
        const message =
          failure instanceof ApiClientError
            ? failure.message
            : failure instanceof Error
              ? failure.message
              : "初始化配置引导失败";
        setLocalOnboarding((prev) =>
          prev
            ? {
                ...prev,
                loading: false,
                steps: prev.steps.map((step) => ({
                  ...step,
                  status: "error",
                  summary: message,
                })),
                error: message,
              }
            : null,
        );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  async function handleLocalOnboardingExecute(formPayload: Record<string, unknown>) {
    setLocalOnboarding((prev) =>
      prev
        ? {
            ...prev,
            applying: true,
            applyError: "",
            card: prev.card ? { ...prev.card, status: "executing", error_message: "" } : null,
          }
        : null,
    );
    try {
      const res = await applyOnboarding.mutateAsync(formPayload);
      const updatedIso = new Date().toISOString();
      const sanitizedPayload = { ...formPayload };
      delete sanitizedPayload.team_token;
      delete sanitizedPayload.teamToken;
      setLocalOnboarding((prev) =>
        prev
          ? {
              ...prev,
              applying: false,
              applyError: "",
              card: prev.card
                ? {
                    ...prev.card,
                    status: "succeeded",
                    payload: sanitizedPayload,
                    result: res.result,
                    error_message: "",
                    updated_at: updatedIso,
                  }
                : null,
            }
          : null,
      );
      notify(
        res.status === "dismissed"
          ? "已保持单机模式"
          : `已保存本机成员 ${String(res.result.display_name || res.result.member || "")}`,
        "success",
      );
    } catch (failure) {
      const message =
        failure instanceof ApiClientError
          ? failure.message
          : failure instanceof Error
            ? failure.message
            : "保存团队配置失败";
      setLocalOnboarding((prev) =>
        prev
          ? {
              ...prev,
              applying: false,
              applyError: message,
              card: prev.card ? { ...prev.card, status: "failed", error_message: message } : null,
            }
          : null,
      );
    }
  }

  async function handleLocalOnboardingDismiss() {
    setLocalOnboarding((prev) => (prev ? { ...prev, applying: true, applyError: "" } : null));
    try {
      await applyOnboarding.mutateAsync({ onboarding_dismissed: true });
      setLocalOnboarding(null);
      notify("已保持单机模式，随时可在「设置 → 团队与共享」开启团队协作", "success");
    } catch (failure) {
      const message =
        failure instanceof ApiClientError
          ? failure.message
          : failure instanceof Error
            ? failure.message
            : "保存单机偏好失败";
      setLocalOnboarding((prev) =>
        prev ? { ...prev, applying: false, applyError: message } : null,
      );
    }
  }

  useEffect(() => {
    const handoff = location.state as ChatHandoffState | null;
    if (
      !handoff ||
      (!handoff.prefillSkillId &&
        !handoff.prefillMentions?.length &&
        !handoff.prefillInput &&
        !handoff.prefillWorkerAgents?.length)
    ) {
      return;
    }
    const nextMentions = handoff.prefillMentions?.length
      ? handoff.prefillMentions.filter((item, idx, arr) => {
          const key = `${item.type}:${item.id}`;
          return arr.findIndex((other) => `${other.type}:${other.id}` === key) === idx;
        })
      : null;
    navigate(location.pathname, { replace: true, state: null });
    if (handoff.autoRunSkill || handoff.autoSend) {
      if (handoff.prefillSkillId === "config-user" && teamEnabled && !teamMode.currentMember) {
        autoOnboardingTriggeredRef.current = true;
        void startLocalConfigUserTurn("/config-user");
        return;
      }
      if (nextMentions) {
        setChatDraft(draftKey, (prev) => ({ ...prev, mentions: nextMentions }));
      }
      void handleSend(handoff.prefillInput ?? "", {
        preserveMentions: Boolean(nextMentions?.length),
        mentions: nextMentions ?? undefined,
        skillId: handoff.prefillSkillId ?? null,
      });
      return;
    }
    setChatDraft(draftKey, (prev) => {
      const mergedMentions = nextMentions
        ? [...prev.mentions, ...nextMentions].filter((item, idx, arr) => {
            const key = `${item.type}:${item.id}`;
            return arr.findIndex((other) => `${other.type}:${other.id}` === key) === idx;
          })
        : prev.mentions;
      const baseInput =
        handoff.prefillInput !== undefined && handoff.prefillInput !== ""
          ? handoff.prefillInput
          : prev.input;
      return {
        input: nextMentions ? ensureMentionsInText(baseInput, nextMentions) : baseInput,
        mentions: mergedMentions,
        attachments: prev.attachments ?? [],
        skillId: handoff.prefillSkillId || prev.skillId,
        workerAgents: handoff.prefillWorkerAgents?.length
          ? handoff.prefillWorkerAgents
          : (prev.workerAgents ?? []),
        permissionMode: handoff.prefillPermissionMode ?? prev.permissionMode ?? "edit",
        autoDispatch:
          handoff.prefillAutoDispatch !== undefined
            ? handoff.prefillAutoDispatch
            : Boolean(prev.autoDispatch),
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, location.key, location.pathname, location.state, navigate]);

  useEffect(() => {
    const handoff = location.state as ChatHandoffState | null;
    const hasHandoff = Boolean(
      handoff &&
      (handoff.prefillSkillId || handoff.prefillMentions?.length || handoff.prefillInput),
    );
    if (
      paramId ||
      hasHandoff ||
      activeLive ||
      localOnboarding ||
      hasDraftContent(activeDraft) ||
      autoOnboardingTriggeredRef.current ||
      !teamEnabled ||
      localTeam.data?.needsOnboarding !== true
    ) {
      return;
    }
    autoOnboardingTriggeredRef.current = true;
    void startLocalConfigUserTurn("/config-user");
  }, [
    paramId,
    location.state,
    activeLive,
    localOnboarding,
    activeDraft,
    teamEnabled,
    localTeam.data?.needsOnboarding,
    startLocalConfigUserTurn,
  ]);

  useEffect(() => {
    if (!contextOpen || reportOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [contextOpen, reportOpen]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !shouldStickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [
    sessionQuery.data?.messages.length,
    activeLive?.assistantContent,
    activeLive?.steps.length,
    activeLive?.pendingProposals.length,
    localOnboarding?.card?.id,
    localOnboarding?.card?.status,
  ]);

  const allSessions = sessionsQuery.data?.items ?? [];
  const activeSession = sessionQuery.data;
  const activeSessionTitle = useMemo(() => {
    if (!paramId) return "";
    return activeSession?.title || allSessions.find((item) => item.id === paramId)?.title || "对话";
  }, [paramId, activeSession?.title, allSessions]);

  useEffect(() => {
    if (!paramId) return;
    setLastActiveSession({ id: paramId, title: activeSessionTitle || "对话" });
  }, [paramId, activeSessionTitle]);
  const messages: ChatMessage[] = paramId ? (activeSession?.messages ?? []) : [];
  const hasCheckpointBoundCard = useMemo(
    () =>
      messages.some((msg) =>
        (msg.action_cards ?? []).some(
          (card) =>
            typeof card.preview?.checkpoint_thread_id === "string" &&
            card.preview.checkpoint_thread_id.trim().length > 0,
        ),
      ),
    [messages],
  );
  const checkpointsQuery = useAgentCheckpoints({
    enabled: Boolean(paramId && hasCheckpointBoundCard),
  });
  const interruptedThreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of checkpointsQuery.data?.items ?? []) {
      if (item.status === "interrupted" && item.threadId) {
        ids.add(item.threadId);
      }
    }
    return ids;
  }, [checkpointsQuery.data]);
  const latestAssistantMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "assistant") return messages[i]!.id;
    }
    return "";
  }, [messages]);
  const aiConfigured = Boolean(
    localSettings.data?.ai?.baseUrl &&
    localSettings.data?.ai?.model &&
    localSettings.data?.ai?.apiKeySet,
  );
  const contextSnapshot = useMemo(
    () =>
      buildContextUsageSnapshot({
        meta: contextMeta.data,
        fallbackModel: localSettings.data?.ai?.model || "",
        messages,
        sessionSummaryMd: activeSession?.summary_md,
        sessionSummaryUptoSeq: activeSession?.summary_upto_seq,
        live: activeLive,
        draftInput: input,
        draftMentions: mentions,
        draftAttachments,
        liveUsage,
      }),
    [
      contextMeta.data,
      localSettings.data?.ai?.model,
      messages,
      activeSession?.summary_md,
      activeSession?.summary_upto_seq,
      activeLive,
      input,
      mentions,
      draftAttachments,
      liveUsage,
    ],
  );

  function closeTab(tabId: string) {
    const remainingPersisted = openTabs.filter((id) => id !== tabId && id !== NEW_CHAT_DRAFT_KEY);
    removeChatTab(tabId);
    if (tabId === NEW_CHAT_DRAFT_KEY) {
      if (!paramId && remainingPersisted.length > 0) {
        navigate(`/chat/${remainingPersisted[remainingPersisted.length - 1]}`, { replace: true });
      }
      return;
    }
    if (tabId === paramId) {
      const fallback = remainingPersisted[remainingPersisted.length - 1];
      navigate(fallback ? `/chat/${fallback}` : "/chat", { replace: true });
    }
  }

  function buildStreamHandlers(
    sessionId: string,
    token: number,
    state: { receivedStreamEvent: boolean; receivedTerminal: boolean; runId: string },
  ): StreamTurnHandlers {
    const isCurrent = () => isMountedRef.current && streamTokenRef.current === token;
    const markTerminal = () => {
      state.receivedTerminal = true;
      if (state.runId && isCurrent()) {
        setCompletedRemoteKey(`${sessionId}:${state.runId}`);
      }
    };
    const upsertStep = (steps: ChatStep[], step: ChatStep) => {
      const idx = steps.findIndex((item) => item.id === step.id);
      if (idx >= 0) return steps.map((item) => (item.id === step.id ? step : item));
      return [...steps, step];
    };
    return {
      onSnapshot: (snapshot) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        if (snapshot.runId) {
          state.runId = snapshot.runId;
          attachedKeyRef.current = `${sessionId}:${snapshot.runId}`;
          setLiveXRayRun({ sessionId, runId: snapshot.runId });
          setSelectedXRayRunId(snapshot.runId);
          setFocusXRayMessageId("");
        }
        setLive({
          sessionId,
          isResume: snapshot.isResume,
          ...(snapshot.userMessageId ? { userMessageId: snapshot.userMessageId } : {}),
          userContent: snapshot.userContent,
          userMentions: snapshot.userMentions,
          userAttachments: snapshot.userAttachments ?? [],
          assistantContent: snapshot.assistantContent,
          steps: snapshot.steps,
          pendingProposals: snapshot.pendingProposals,
          error: snapshot.error,
        });
        if (snapshot.skillJob) {
          setLiveSkillJob({ ...snapshot.skillJob, sessionId });
        }
        if (snapshot.usage) {
          setLiveUsage(snapshot.usage);
        }
      },
      onTitleUpdated: (title) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        updateLastActiveSessionTitle(sessionId, title);
        void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
      },
      onXRayRun: (runId, userMessageId) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        state.runId = runId;
        attachedKeyRef.current = `${sessionId}:${runId}`;
        setLiveXRayRun({ sessionId, runId });
        setSelectedXRayRunId(runId);
        setFocusXRayMessageId("");
        if (userMessageId) {
          setLive((prev) => (prev ? { ...prev, userMessageId } : prev));
        }
      },
      onSkillJob: (job) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        setLiveSkillJob({ ...job, sessionId });
      },
      onCheckpoint: () => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        void queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
      },
      onStepStart: (step) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        setLive((prev) => (prev ? { ...prev, steps: upsertStep(prev.steps, step) } : prev));
      },
      onStepUpdate: (step) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        setLive((prev) => (prev ? { ...prev, steps: upsertStep(prev.steps, step) } : prev));
      },
      onStepDone: (step) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        setLive((prev) => (prev ? { ...prev, steps: upsertStep(prev.steps, step) } : prev));
      },
      onTextDelta: (delta) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        setLive((prev) =>
          prev ? { ...prev, assistantContent: prev.assistantContent + delta } : prev,
        );
      },
      onActionCard: (proposal) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        setLive((prev) =>
          prev ? { ...prev, pendingProposals: [...prev.pendingProposals, proposal] } : prev,
        );
      },
      onUiEffect: (effect) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        dispatchClientUiEffects([effect], {
          queryClient,
          navigate,
          currentPathname: location.pathname,
        });
      },
      onUsage: (usage) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        setLiveUsage(usage);
      },
      onCompaction: () => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        void queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
        void queryClient.invalidateQueries({ queryKey: ["agent-context-meta", sessionId] });
      },
      onPersisted: () => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        markTerminal();
        void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
        void queryClient.invalidateQueries({ queryKey: ["agent-context-meta", sessionId] });
        void queryClient.invalidateQueries({ queryKey: ["agent-xray-runs"] });
        void queryClient.invalidateQueries({ queryKey: ["agent-xray-run"] });
        void queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
      },
      onDone: () => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        markTerminal();
      },
      onError: (message) => {
        if (!isCurrent()) return;
        state.receivedStreamEvent = true;
        markTerminal();
        setLive((prev) => (prev ? { ...prev, error: message } : prev));
      },
    };
  }

  function finalizeStreamSubscription(sessionId: string, token: number, detached: boolean) {
    if (detached) {
      void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] }).finally(() => {
        clearSessionRunning(sessionId);
        clearSessionRunning(NEW_CHAT_DRAFT_KEY);
        if (sessionId && sessionId !== NEW_CHAT_DRAFT_KEY) {
          void queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
        }
      });
    } else {
      clearSessionRunning(sessionId);
      clearSessionRunning(NEW_CHAT_DRAFT_KEY);
      void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
    }
    if (isMountedRef.current && streamTokenRef.current === token) {
      abortRef.current = null;
      streamSessionRef.current = "";
      setLiveSkillJob(null);
      setLiveXRayRun(null);
      setStreaming(false);
    }
  }

  async function attachToActiveTurn(sessionId: string, runId: string) {
    const key = `${sessionId}:${runId}`;
    const token = streamTokenRef.current + 1;
    streamTokenRef.current = token;
    const isCurrent = () => isMountedRef.current && streamTokenRef.current === token;
    const controller = new AbortController();
    abortRef.current = controller;
    streamSessionRef.current = sessionId;
    attachedKeyRef.current = key;
    setStreaming(true);

    const tracker = { receivedStreamEvent: false, receivedTerminal: false, runId };
    try {
      const outcome = await attachAgentTurnStream(
        sessionId,
        buildStreamHandlers(sessionId, token, tracker),
        controller.signal,
      );
      if (outcome === "unsupported" || !isCurrent()) return;
      if (outcome === "not_active") {
        setCompletedRemoteKey(key);
        await queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
        await queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
        await queryClient.invalidateQueries({ queryKey: ["agent-xray-runs"] });
        await queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
        if (isCurrent()) setLive(null);
        return;
      }
      await queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
      await queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
      await queryClient.invalidateQueries({ queryKey: ["agent-xray-runs"] });
      await queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
      if (!isCurrent()) return;
      if (!tracker.receivedTerminal && !controller.signal.aborted) {
        setLive((prev) =>
          prev
            ? {
                ...prev,
                error: "流式连接意外中断，未收到完整落库回执，请刷新或查看透视台确认结果",
              }
            : null,
        );
      } else {
        setLive(null);
      }
    } catch (failure) {
      if (controller.signal.aborted || !isCurrent()) return;
      const message =
        failure instanceof ApiClientError
          ? failure.message
          : failure instanceof Error
            ? failure.message
            : "重新连接对话流失败";
      setLive((prev) => (prev ? { ...prev, error: message } : null));
    } finally {
      finalizeStreamSubscription(sessionId, token, controller.signal.aborted);
    }
  }

  useEffect(() => {
    const runId = activeRemoteRun?.runId;
    if (!paramId || !runId) return;
    const key = `${paramId}:${runId}`;
    if (streamSessionRef.current === paramId || attachedKeyRef.current === key) return;
    void attachToActiveTurn(paramId, runId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramId, activeRemoteRun?.runId]);

  async function handleResumeCheckpoint(req: CheckpointResumeRequest) {
    const sessionId = paramId;
    if (!sessionId || !req.threadId || isSessionBusy) return;
    shouldStickBottomRef.current = true;
    const token = streamTokenRef.current + 1;
    streamTokenRef.current = token;
    const isCurrent = () => isMountedRef.current && streamTokenRef.current === token;
    setCompletedRemoteKey("");
    setLiveSkillJob(null);
    setStreaming(true);
    markSessionRunning(sessionId);
    setLive({
      sessionId,
      isResume: true,
      userContent: "",
      userMentions: [],
      userAttachments: [],
      assistantContent: "",
      steps: [],
      pendingProposals: [],
      error: "",
    });

    const controller = new AbortController();
    abortRef.current = controller;
    streamSessionRef.current = sessionId;
    const tracker = { receivedStreamEvent: false, receivedTerminal: false, runId: "" };

    try {
      await streamResumeAgentTurn(
        sessionId,
        { threadId: req.threadId, cardId: req.cardId },
        buildStreamHandlers(sessionId, token, tracker),
        controller.signal,
      );
      if (!isCurrent()) return;
      await queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
      await queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
      await queryClient.invalidateQueries({ queryKey: ["agent-xray-runs"] });
      await queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
      if (!isCurrent()) return;
      if (!tracker.receivedTerminal && !controller.signal.aborted) {
        setLive((prev) =>
          prev
            ? {
                ...prev,
                error: "断点恢复流式连接意外中断，请点击卡片上的「从断点继续推理」重试",
              }
            : null,
        );
      } else {
        setLive(null);
      }
    } catch (failure) {
      if (controller.signal.aborted || !isCurrent()) return;
      const message =
        failure instanceof ApiClientError
          ? failure.message
          : failure instanceof Error
            ? failure.message
            : "断点恢复执行失败";
      await queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
      if (isCurrent()) setLive((prev) => (prev ? { ...prev, error: message } : null));
    } finally {
      finalizeStreamSubscription(sessionId, token, controller.signal.aborted);
    }
  }

  async function handleSend(
    overrideText?: string,
    options?: {
      preserveMentions?: boolean;
      mentions?: ChatMention[];
      skillId?: string | null;
      skill?: AgentSkillSummary | null;
    },
  ) {
    const rawContent = (overrideText ?? input).trim();
    const activeSkillId =
      options && ("skillId" in options || "skill" in options)
        ? (options.skillId ?? options.skill?.id ?? "")
        : overrideText !== undefined
          ? ""
          : (selectedSkill?.id ?? "");
    const currentAttachments = overrideText !== undefined ? [] : draftAttachments;
    if (overrideText === undefined) {
      if (pendingUploads.some((item) => item.status === "uploading")) {
        notify("图片上传中，请稍候片刻再发送", "warning", "chat-image-uploading");
        return;
      }
      if (pendingUploads.some((item) => item.status === "error")) {
        notify("存在上传失败的图片，请重试或移除后再发送", "warning", "chat-image-upload-error");
        return;
      }
    }
    if (
      (!rawContent && !activeSkillId && currentAttachments.length === 0) ||
      isSessionBusy ||
      createSession.isPending
    ) {
      return;
    }
    const content = activeSkillId
      ? rawContent.startsWith(`/${activeSkillId}`)
        ? rawContent
        : rawContent
          ? `/${activeSkillId} ${rawContent}`
          : `/${activeSkillId}`
      : rawContent;
    const isConfigUserRequest =
      activeSkillId === "config-user" || /^\/config-user(?:\s|$)/i.test(content);
    if (isConfigUserRequest && teamEnabled && !paramId && !teamMode.currentMember) {
      clearChatDraft(draftKey);
      void startLocalConfigUserTurn(content);
      return;
    }
    setLocalOnboarding(null);
    const currentMentions =
      options?.mentions !== undefined
        ? options.mentions
        : overrideText !== undefined && !options?.preserveMentions
          ? []
          : mentions;
    const savedDraft = overrideText === undefined ? { ...activeDraft } : null;
    clearChatDraft(draftKey);
    shouldStickBottomRef.current = true;
    const token = streamTokenRef.current + 1;
    streamTokenRef.current = token;
    const isCurrent = () => isMountedRef.current && streamTokenRef.current === token;
    setCompletedRemoteKey("");
    setLiveSkillJob(null);
    setStreaming(true);
    markSessionRunning(draftKey);
    setLive({
      sessionId: draftKey,
      userContent: content,
      userMentions: currentMentions,
      userAttachments: currentAttachments,
      assistantContent: "",
      steps: [],
      pendingProposals: [],
      error: "",
    });

    const controller = new AbortController();
    abortRef.current = controller;
    streamSessionRef.current = draftKey;

    let sessionId = paramId;
    const tracker = { receivedStreamEvent: false, receivedTerminal: false, runId: "" };
    const turnBody = {
      content,
      mentions: currentMentions,
      ...(currentAttachments.length
        ? { attachment_ids: currentAttachments.map((item) => item.id) }
        : {}),
      ...(activeSkillId ? { skill: { id: activeSkillId } } : {}),
      ...(workerAgents.length > 0
        ? {
            worker_routing: {
              agents: workerAgents,
              permission_mode: workerPermissionMode,
              auto_dispatch: workerAutoDispatch,
            },
          }
        : {}),
    };
    try {
      if (!sessionId) {
        const created = await createSession.mutateAsync("新对话");
        sessionId = created.id;
        replaceChatTab(NEW_CHAT_DRAFT_KEY, created.id);
        setLastActiveSession({ id: created.id, title: created.title || "新对话" });
        if (explicitCancelTokenRef.current === token) {
          clearSessionRunning(NEW_CHAT_DRAFT_KEY);
          return;
        }
        transferRunningSession(NEW_CHAT_DRAFT_KEY, created.id);
        if (!isCurrent() || controller.signal.aborted) {
          await startAgentTurnDetached(sessionId, turnBody);
          void queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
          void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
          return;
        }
        streamSessionRef.current = created.id;
        setLive((prev) => (prev ? { ...prev, sessionId: created.id } : prev));
        navigate(`/chat/${created.id}`, { replace: true });
      }

      await streamAgentTurn(
        sessionId,
        turnBody,
        buildStreamHandlers(sessionId, token, tracker),
        controller.signal,
      );
      if (!isCurrent()) return;
      await queryClient.invalidateQueries({ queryKey: ["chat-session", sessionId] });
      await queryClient.invalidateQueries({ queryKey: ["chat-sessions"] });
      await queryClient.invalidateQueries({ queryKey: ["agent-xray-runs"] });
      await queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
      if (!isCurrent()) return;
      if (!tracker.receivedTerminal && !controller.signal.aborted) {
        setLive((prev) =>
          prev
            ? {
                ...prev,
                error: "流式连接意外中断，未收到完整落库回执，请刷新或查看透视台确认结果",
              }
            : null,
        );
      } else {
        setLive(null);
      }
    } catch (failure) {
      if (controller.signal.aborted || !isCurrent()) return;
      if (isConfigUserRequest && !tracker.receivedStreamEvent) {
        setLive(null);
        void startLocalConfigUserTurn(content);
        return;
      }
      if (savedDraft && !tracker.receivedStreamEvent) {
        setChatDraft(sessionId || draftKey, savedDraft);
      }
      const message =
        failure instanceof ApiClientError
          ? failure.message
          : failure instanceof Error
            ? failure.message
            : "发送消息失败";
      if (failure instanceof ApiClientError && failure.status === 409) {
        void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
      }
      setLive((prev) => (prev ? { ...prev, error: message } : null));
    } finally {
      finalizeStreamSubscription(sessionId || draftKey, token, controller.signal.aborted);
    }
  }

  function handleStop() {
    const targetSessionId =
      paramId || (streamSessionRef.current !== NEW_CHAT_DRAFT_KEY ? streamSessionRef.current : "");
    if (!targetSessionId) {
      if (streamSessionRef.current === NEW_CHAT_DRAFT_KEY) {
        explicitCancelTokenRef.current = streamTokenRef.current;
        abortRef.current?.abort();
      }
      return;
    }
    void cancelAgentTurn(targetSessionId)
      .then((res) => {
        if (!res.cancelled || streamSessionRef.current !== targetSessionId) {
          if (!res.cancelled) clearSessionRunning(targetSessionId);
          void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
          void queryClient.invalidateQueries({ queryKey: ["chat-session", targetSessionId] });
        }
      })
      .catch(() => {
        void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
      });
  }

  function startNewTab() {
    navigate("/chat");
  }

  const hasNewDraft = hasDraftContent(workspaceState.drafts[NEW_CHAT_DRAFT_KEY]);
  const tabItems = openTabs
    .filter((id) => id !== NEW_CHAT_DRAFT_KEY)
    .map((id) => {
      const summary = allSessions.find((item) => item.id === id);
      if (summary) return summary;
      if (activeSession && activeSession.id === id) return activeSession;
      return {
        id,
        title: "对话",
        pinned: false,
        last_message_at: null,
        created_at: "",
        updated_at: "",
      };
    })
    .filter((item, idx, arr) => arr.findIndex((other) => other.id === item.id) === idx);
  const showNewDraftTab = !paramId || hasNewDraft;
  const newDraftRunning = runningIds.has(NEW_CHAT_DRAFT_KEY);

  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    syncTabScroll();
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
        event.preventDefault();
        el.scrollLeft += event.deltaY;
        syncTabScroll();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("resize", syncTabScroll);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => syncTabScroll());
      observer.observe(el);
    }
    return () => {
      el.removeEventListener("wheel", onWheel);
      window.removeEventListener("resize", syncTabScroll);
      observer?.disconnect();
    };
  }, [syncTabScroll]);

  useEffect(() => {
    syncTabScroll();
    const activeEl = tabsRef.current?.querySelector<HTMLElement>(".chat-tab.active");
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    }
  }, [paramId, tabItems.length, showNewDraftTab, syncTabScroll]);

  const isEmptyHero =
    !paramId && messages.length === 0 && !activeLive && !localOnboarding && !activeRemoteRun;

  const starterGrid = (
    <div className="chat-starter-grid">
      {(teamEnabled && teamMode.currentMember
        ? [TEAM_SYNC_STARTER, ...STARTER_PROMPTS]
        : STARTER_PROMPTS
      ).map((item) => {
        const StarterIcon = item.icon;
        return (
          <button
            key={item.title}
            type="button"
            className="chat-starter-card"
            title={item.desc}
            onClick={() => {
              if (item.skillId === "team-sync") {
                void handleSend("", { skillId: "team-sync" });
                return;
              }
              setChatDraft(draftKey, (prev) => ({
                ...prev,
                input: item.prompt,
                skillId: item.skillId || "",
              }));
            }}
          >
            <StarterIcon size={14} />
            <strong>{item.title}</strong>
          </button>
        );
      })}
    </div>
  );

  const sessionArtifacts = useMemo(
    () => (paramId ? extractSessionArtifactEntities(messages) : []),
    [paramId, messages],
  );

  const handleMentionSessionArtifact = (mention: ChatMention) => {
    setChatDraft(draftKey, (prev) => {
      const mergedMentions = prev.mentions.some(
        (item) => item.type === mention.type && item.id === mention.id,
      )
        ? prev.mentions
        : [...prev.mentions, mention];
      const nextInput = ensureMentionsInText(prev.input, mergedMentions);
      return { ...prev, input: nextInput, mentions: mergedMentions };
    });
  };

  const renderChatComposerDock = (placement: "centered" | "floating", belowSlot?: ReactNode) => (
    <FloatingCommandDock
      placement={placement}
      editing={composerEditing}
      aboveSlot={
        paramId && sessionArtifacts.length > 0 ? (
          <ChatSessionArtifactsBar
            items={sessionArtifacts}
            onMentionEntity={handleMentionSessionArtifact}
          />
        ) : undefined
      }
      belowSlot={belowSlot}
      renderComposer={({ embeddedOrbSlot, onComposerFocus }) => (
        <ChatComposer
          value={input}
          mentions={mentions}
          attachments={composerAttachments}
          visionWarningModel={
            contextMeta.data?.vision_hint?.likely_text_only
              ? contextMeta.data.vision_hint.model
              : ""
          }
          selectedSkill={selectedSkill}
          workerAgents={workerAgents}
          workerPermissionMode={workerPermissionMode}
          workerAutoDispatch={workerAutoDispatch}
          streaming={isSessionBusy}
          disabled={createSession.isPending}
          leadingToolSlot={embeddedOrbSlot}
          onFocusComposer={onComposerFocus}
          onEditingChange={setComposerEditing}
          contextTrigger={
            <ContextUsageTrigger
              snapshot={contextSnapshot}
              open={contextOpen}
              onToggle={() => setContextOpen((v) => !v)}
            />
          }
          contextPopover={
            contextOpen ? (
              <ChatContextUsageCard
                snapshot={contextSnapshot}
                onCollapse={() => setContextOpen(false)}
                onOpenReport={() => setReportOpen(true)}
                onCompact={paramId ? () => compactSession.mutate(paramId) : undefined}
                compacting={compactSession.isPending}
              />
            ) : null
          }
          onDismissContext={contextOpen && !reportOpen ? () => setContextOpen(false) : undefined}
          onChange={setInput}
          onMentionsChange={setMentions}
          onAddFiles={handleAddFiles}
          onRemoveAttachment={handleRemoveAttachment}
          onRetryAttachment={handleRetryAttachment}
          onPreviewAttachment={handlePreviewAttachment}
          onSkillChange={setSelectedSkill}
          onWorkerRoutingChange={setWorkerRouting}
          onQuickAction={({ text, skillId, skill }) =>
            void handleSend(text, { preserveMentions: true, skillId, skill })
          }
          onSend={() => void handleSend()}
          onStop={handleStop}
        />
      )}
    />
  );

  return (
    <AppShell hideGlobalDock>
      <section className={"chat-page" + (isEmptyHero ? " is-empty-hero" : "")}>
        <header
          className={
            "chat-topbar" +
            (isEmptyHero && tabItems.length === 0 && !xrayOpen && !inspectedSubAgent
              ? " is-minimal"
              : "")
          }
        >
          <div className="chat-tabs-shell">
            {tabScrollState.left ? (
              <button
                type="button"
                className="chat-tabs-nav"
                aria-label="向左滚动标签"
                title="向左滚动"
                onClick={() => scrollTabsBy(-240)}
              >
                <ChevronLeft size={14} />
              </button>
            ) : null}
            <div
              ref={tabsRef}
              className={
                "chat-tabs" +
                (tabScrollState.left ? " can-scroll-left" : "") +
                (tabScrollState.right ? " can-scroll-right" : "")
              }
              role="tablist"
              aria-label="已打开的对话"
              onScroll={syncTabScroll}
            >
              {tabItems.map((tab) => {
                const isActive = tab.id === paramId;
                const isRunning = runningIds.has(tab.id);
                return (
                  <div
                    key={tab.id}
                    className={
                      "chat-tab" + (isActive ? " active" : "") + (isRunning ? " is-running" : "")
                    }
                    role="tab"
                    aria-selected={isActive}
                    data-running={isRunning ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="chat-tab-trigger"
                      title={isRunning ? `${tab.title}（进行中）` : tab.title}
                      onClick={() => navigate(`/chat/${tab.id}`)}
                    >
                      {isRunning ? <SessionRunningSpinner size={12} /> : null}
                      <span>{tab.title}</span>
                    </button>
                    {tabItems.length > 1 || hasNewDraft ? (
                      <button
                        type="button"
                        className="chat-tab-close"
                        aria-label={"关闭标签 " + tab.title}
                        onClick={() => closeTab(tab.id)}
                      >
                        <X size={12} />
                      </button>
                    ) : null}
                  </div>
                );
              })}
              {showNewDraftTab ? (
                <div
                  className={
                    "chat-tab" +
                    (!paramId ? " active" : "") +
                    (hasNewDraft ? " has-draft" : "") +
                    (newDraftRunning ? " is-running" : "")
                  }
                  role="tab"
                  aria-selected={!paramId}
                  data-running={newDraftRunning ? "true" : undefined}
                >
                  <button
                    type="button"
                    className="chat-tab-trigger"
                    title={
                      newDraftRunning
                        ? "新对话（进行中）"
                        : hasNewDraft
                          ? "新对话（含未发送内容）"
                          : "新对话"
                    }
                    onClick={() => navigate("/chat")}
                  >
                    {newDraftRunning ? <SessionRunningSpinner size={12} /> : null}
                    <span>新对话</span>
                    {hasNewDraft && !newDraftRunning ? (
                      <i className="chat-tab-draft-dot" aria-label="未发送草稿" />
                    ) : null}
                  </button>
                  {hasNewDraft ? (
                    <button
                      type="button"
                      className="chat-tab-close"
                      aria-label="关闭标签 新对话"
                      title="清空未发送的新对话草稿"
                      onClick={() => closeTab(NEW_CHAT_DRAFT_KEY)}
                    >
                      <X size={12} />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            {tabScrollState.right ? (
              <button
                type="button"
                className="chat-tabs-nav"
                aria-label="向右滚动标签"
                title="向右滚动"
                onClick={() => scrollTabsBy(240)}
              >
                <ChevronRight size={14} />
              </button>
            ) : null}
          </div>

          <div className="chat-topbar-actions" ref={topbarActionsRef}>
            <button
              type="button"
              className={"chat-xray-toggle" + (xrayOpen ? " is-open" : "")}
              aria-label="打开或关闭 Agent 全量透视台"
              aria-pressed={xrayOpen}
              title="Agent 全量透视台（0 隐藏 · 0 过滤）"
              onClick={() => updateXRayOpen(!xrayOpen)}
            >
              <Activity size={14} />
              <span>透视台</span>
            </button>
            <button
              type="button"
              className="chat-icon-btn"
              aria-label="新标签对话"
              title="新建对话"
              onClick={startNewTab}
            >
              <Plus size={15} />
            </button>
            <div className="chat-popover-anchor">
              <button
                type="button"
                className="chat-icon-btn"
                aria-label="最近对话"
                title="最近对话"
                aria-expanded={historyOpen}
                onClick={() => {
                  setMenuOpen(false);
                  setHistoryOpen((v) => !v);
                }}
              >
                <Clock size={15} />
              </button>
              {historyOpen ? (
                <div className="chat-dropdown" role="menu">
                  <div className="chat-dropdown-title">最近对话</div>
                  {allSessions.length ? (
                    allSessions.slice(0, 12).map((item) => {
                      const itemRunning = runningIds.has(item.id);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="menuitem"
                          className={
                            (item.id === paramId ? "active" : "") +
                            (itemRunning ? " is-running" : "")
                          }
                          onClick={() => {
                            setHistoryOpen(false);
                            navigate(`/chat/${item.id}`);
                          }}
                        >
                          {itemRunning ? <SessionRunningSpinner size={12} /> : null}
                          <span>{item.title}</span>
                        </button>
                      );
                    })
                  ) : (
                    <p className="chat-dropdown-empty">暂无历史对话</p>
                  )}
                </div>
              ) : null}
            </div>
            {paramId ? (
              <div className="chat-popover-anchor">
                <button
                  type="button"
                  className="chat-icon-btn"
                  aria-label="更多操作"
                  title="更多操作"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    setHistoryOpen(false);
                    setMenuOpen((v) => !v);
                  }}
                >
                  <MoreHorizontal size={15} />
                </button>
                {menuOpen ? (
                  <div className="chat-dropdown" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        setRenameValue(activeSession?.title || "");
                        setRenaming(true);
                      }}
                    >
                      重命名对话
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="is-danger"
                      onClick={() => {
                        setMenuOpen(false);
                        if (streamSessionRef.current === paramId || live?.sessionId === paramId) {
                          explicitCancelTokenRef.current = streamTokenRef.current;
                          detachCurrentStream();
                        }
                        deleteSession.mutate(paramId, {
                          onSuccess: () => closeTab(paramId),
                        });
                      }}
                    >
                      <Trash2 size={13} />
                      <span>删除当前对话</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </header>

        {renaming && paramId ? (
          <form
            className="chat-rename-bar"
            onSubmit={(event) => {
              event.preventDefault();
              const title = renameValue.trim();
              setRenaming(false);
              if (title) renameSession.mutate({ id: paramId, title });
            }}
          >
            <input
              aria-label="修改对话标题"
              value={renameValue}
              autoFocus
              onChange={(event) => setRenameValue(event.target.value)}
            />
            <button type="button" onClick={() => setRenaming(false)}>
              取消
            </button>
            <button type="submit" className="primary">
              保存
            </button>
          </form>
        ) : null}

        {localSettings.data && !aiConfigured ? (
          <div className="chat-setup-banner" role="status">
            <AlertTriangle size={15} />
            <span>尚未配置本机 AI 模型与密钥，配置后即可开启对话意图识别。</span>
            <Link to="/settings">前往设置配置 →</Link>
          </div>
        ) : null}

        <div className="chat-workspace-split">
          <div className="chat-main-pane">
            <div
              className="chat-scroll"
              ref={scrollRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                shouldStickBottomRef.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              }}
            >
              <div className="chat-stream">
                {isEmptyHero ? (
                  <div className="chat-welcome">
                    <h1>用对话驱动需求、工作台与发布排期</h1>
                    {renderChatComposerDock("centered", starterGrid)}
                  </div>
                ) : null}

                {!paramId && localOnboarding ? (
                  <>
                    <div className="chat-turn is-user">
                      <div className="chat-user-bubble">
                        <p>{localOnboarding.userContent}</p>
                      </div>
                    </div>
                    <div className="chat-turn is-assistant">
                      <div className="chat-assistant-block">
                        <ChatStepTimeline
                          steps={localOnboarding.steps}
                          streaming={localOnboarding.loading}
                        />
                        {localOnboarding.markdown ? (
                          <ChatMarkdown content={localOnboarding.markdown} />
                        ) : null}
                        {localOnboarding.error ? (
                          <p className="chat-turn-error" role="alert">
                            {localOnboarding.error}
                          </p>
                        ) : null}
                        {localOnboarding.card ? (
                          <ChatActionCardView
                            card={localOnboarding.card}
                            localExecution={{
                              onExecute: (formPayload) => handleLocalOnboardingExecute(formPayload),
                              onCancel: () => setLocalOnboarding(null),
                              onDismissStandalone: () => void handleLocalOnboardingDismiss(),
                              busy: localOnboarding.applying,
                              error: localOnboarding.applyError,
                            }}
                            onQuickFollowUp={(action) => {
                              setLocalOnboarding(null);
                              void handleSend(action.prompt ?? "", {
                                skillId: action.skillId ?? null,
                              });
                            }}
                          />
                        ) : null}
                      </div>
                    </div>
                  </>
                ) : null}

                {messages.map((msg) => {
                  const userSegments =
                    msg.role === "user" && msg.content_md
                      ? tokenizeTextWithMentions(msg.content_md, msg.mentions ?? [])
                      : [];
                  const inlineMentionKeys = new Set(
                    userSegments
                      .filter((seg) => seg.kind === "mention")
                      .map((seg) => `${seg.mention.type}:${seg.mention.id}`),
                  );
                  const headerMentions =
                    msg.role === "user"
                      ? (msg.mentions ?? []).filter(
                          (item) => !inlineMentionKeys.has(`${item.type}:${item.id}`),
                        )
                      : [];
                  return (
                    <div key={msg.id} className={`chat-turn is-${msg.role}`}>
                      {msg.role === "user" ? (
                        <div className="chat-user-bubble">
                          {headerMentions.length ? (
                            <div className="chat-user-mentions">
                              {headerMentions.map((item) => (
                                <span
                                  className="chat-mention-tag-inline"
                                  key={`${item.type}-${item.id}`}
                                >
                                  @{item.label}
                                </span>
                              ))}
                            </div>
                          ) : null}
                          <MessageAttachmentGallery
                            attachments={msg.attachments}
                            onPreview={handlePreviewAttachment}
                          />
                          {msg.content_md ? (
                            <p>
                              {userSegments.map((seg, idx) =>
                                seg.kind === "mention" ? (
                                  <span
                                    className="chat-mention-tag-inline"
                                    key={`${seg.mention.type}-${seg.mention.id}-${idx}`}
                                  >
                                    @{seg.mention.label}
                                  </span>
                                ) : (
                                  <span key={idx}>{seg.text}</span>
                                ),
                              )}
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <div className="chat-assistant-block">
                          <ChatStepTimeline
                            steps={msg.steps || []}
                            onInspectSubAgent={handleInspectSubAgent}
                          />
                          {msg.content_md ? <ChatMarkdown content={msg.content_md} /> : null}
                          {msg.error_message ? (
                            <p className="chat-turn-error" role="alert">
                              {msg.error_message}
                            </p>
                          ) : null}
                          {(msg.action_cards ?? []).map((card) => {
                            const cpThreadId =
                              typeof card.preview?.checkpoint_thread_id === "string"
                                ? card.preview.checkpoint_thread_id.trim()
                                : "";
                            const siblingPendingSameThread = Boolean(
                              cpThreadId &&
                              (msg.action_cards ?? []).some(
                                (other) =>
                                  other.id !== card.id &&
                                  other.preview?.checkpoint_thread_id === cpThreadId &&
                                  (other.status === "pending" || other.status === "executing"),
                              ),
                            );
                            return (
                              <ChatActionCardView
                                key={card.id}
                                card={card}
                                onInspectSubAgent={handleInspectSubAgent}
                                onResumeCheckpoint={(req) => void handleResumeCheckpoint(req)}
                                hasInterruptedCheckpoint={Boolean(
                                  cpThreadId &&
                                  msg.id === latestAssistantMessageId &&
                                  interruptedThreadIds.has(cpThreadId),
                                )}
                                resumeBusy={isSessionBusy}
                                siblingPendingSameThread={siblingPendingSameThread}
                                onQuickFollowUp={(action) => {
                                  if (
                                    card.intent === "configure_user" &&
                                    Boolean(
                                      card.result?.member_changed || card.result?.origin_changed,
                                    )
                                  ) {
                                    navigate("/chat", {
                                      state: buildChatHandoffState({
                                        prefillInput: action.prompt,
                                        prefillSkillId: action.skillId,
                                        autoRunSkill: true,
                                      }),
                                    });
                                    return;
                                  }
                                  void handleSend(action.prompt ?? "", {
                                    skillId: action.skillId ?? null,
                                  });
                                }}
                              />
                            );
                          })}
                          {msg.content_md ||
                          msg.error_message ||
                          (msg.action_cards?.length ?? 0) > 0 ||
                          (msg.steps?.length ?? 0) > 0 ? (
                            <div className="chat-msg-actions">
                              {msg.content_md ? (
                                <CopyMessageButton content={msg.content_md} />
                              ) : null}
                              <button
                                type="button"
                                className="chat-msg-xray-btn"
                                aria-label="透视该条回复的完整运行档案"
                                onClick={() => {
                                  setSelectedXRayRunId("");
                                  setFocusXRayMessageId(msg.id);
                                  updateXRayOpen(true);
                                }}
                              >
                                <Activity size={12} />
                                <span>透视</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  );
                })}

                {!activeLive && activeRemoteRun ? (
                  <div className="chat-turn is-assistant">
                    <div className="chat-assistant-block">
                      <p className="chat-skill-job-note is-live-bg" role="status">
                        <SessionRunningSpinner size={13} />
                        <span>
                          {activeRemoteRun.skillId ? (
                            <>
                              正在后台执行 <code>/{activeRemoteRun.skillId}</code>
                              （会话进行中，完成后结果将自动刷新显示）
                            </>
                          ) : (
                            "该会话正在后台处理中，完成后结果将自动刷新显示…"
                          )}
                        </span>
                      </p>
                    </div>
                  </div>
                ) : null}

                {activeLive ? (
                  <>
                    {!activeLive.isResume &&
                    (activeLive.userContent || activeLive.userAttachments.length > 0) &&
                    !(
                      activeLive.userMessageId &&
                      messages.some((msg) => msg.id === activeLive.userMessageId)
                    )
                      ? (() => {
                          const liveSegments = activeLive.userContent
                            ? tokenizeTextWithMentions(
                                activeLive.userContent,
                                activeLive.userMentions,
                              )
                            : [];
                          const liveInlineKeys = new Set(
                            liveSegments
                              .filter((seg) => seg.kind === "mention")
                              .map((seg) => `${seg.mention.type}:${seg.mention.id}`),
                          );
                          const liveHeaderMentions = activeLive.userMentions.filter(
                            (item) => !liveInlineKeys.has(`${item.type}:${item.id}`),
                          );
                          return (
                            <div className="chat-turn is-user">
                              <div className="chat-user-bubble">
                                {liveHeaderMentions.length ? (
                                  <div className="chat-user-mentions">
                                    {liveHeaderMentions.map((item) => (
                                      <span
                                        className="chat-mention-tag-inline"
                                        key={`${item.type}-${item.id}`}
                                      >
                                        @{item.label}
                                      </span>
                                    ))}
                                  </div>
                                ) : null}
                                <MessageAttachmentGallery
                                  attachments={activeLive.userAttachments}
                                  onPreview={handlePreviewAttachment}
                                />
                                {activeLive.userContent ? (
                                  <p>
                                    {liveSegments.map((seg, idx) =>
                                      seg.kind === "mention" ? (
                                        <span
                                          className="chat-mention-tag-inline"
                                          key={`${seg.mention.type}-${seg.mention.id}-${idx}`}
                                        >
                                          @{seg.mention.label}
                                        </span>
                                      ) : (
                                        <span key={idx}>{seg.text}</span>
                                      ),
                                    )}
                                  </p>
                                ) : null}
                              </div>
                            </div>
                          );
                        })()
                      : null}
                    <div className="chat-turn is-assistant">
                      <div className="chat-assistant-block">
                        <ChatStepTimeline
                          steps={activeLive.steps}
                          streaming={activeStreaming}
                          onInspectSubAgent={handleInspectSubAgent}
                        />
                        {activeLiveSkillJob?.longRunning ? (
                          <p className="chat-skill-job-note" role="status">
                            正在后台执行 <code>/{activeLiveSkillJob.skillId}</code>
                            （长耗时独立任务，切换页面不会中断，完成后结果会自动落库）
                          </p>
                        ) : null}
                        {activeLive.assistantContent ? (
                          <ChatMarkdown content={activeLive.assistantContent} />
                        ) : !activeLive.steps.length && !activeLive.error ? (
                          <p className="chat-thinking-placeholder">
                            {activeLive.isResume ? "正在从检查点断点恢复执行…" : "正在思考…"}
                          </p>
                        ) : null}
                        {activeLive.pendingProposals.map((proposal, idx) => (
                          <div key={idx} className="chat-action-card is-pending is-preview-live">
                            <header className="chat-action-card-header">
                              <strong>{proposal.title}</strong>
                              <span className="chat-action-status is-pending">
                                {proposal.intent === "task_plan" ? "任务计划生成中…" : "生成中…"}
                              </span>
                            </header>
                          </div>
                        ))}
                        {activeLive.error ? (
                          <p className="chat-turn-error" role="alert">
                            {activeLive.error}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            </div>

            {!isEmptyHero ? (
              <footer className="chat-footer">{renderChatComposerDock("centered")}</footer>
            ) : null}
          </div>
          <AgentXRayDrawer
            open={xrayOpen}
            sessionId={paramId}
            selectedRunId={selectedXRayRunId}
            liveRunId={activeLiveXRayRunId}
            focusMessageId={focusXRayMessageId}
            onSelectRunId={(runId) => {
              setFocusXRayMessageId("");
              setSelectedXRayRunId(runId);
            }}
            onClearLiveRun={() => setLiveXRayRun(null)}
            onClose={() => updateXRayOpen(false)}
          />
          <SubAgentInspectorDrawer
            target={inspectedSubAgent}
            onClose={() => setInspectedSubAgent(null)}
            onOpenXRay={(runId) => {
              setInspectedSubAgent(null);
              setFocusXRayMessageId("");
              setSelectedXRayRunId(runId);
              updateXRayOpen(true);
            }}
          />
        </div>
        <ContextUsageReportModal
          open={reportOpen}
          snapshot={contextSnapshot}
          onClose={() => setReportOpen(false)}
          onCompact={paramId ? () => compactSession.mutate(paramId) : undefined}
          compacting={compactSession.isPending}
        />
        {lightbox ? (
          <ChatImageLightbox
            images={lightbox.images}
            activeIndex={lightbox.index}
            onClose={() => setLightbox(null)}
            onNavigate={(nextIndex) =>
              setLightbox((prev) => (prev ? { ...prev, index: nextIndex } : null))
            }
          />
        ) : null}
      </section>
    </AppShell>
  );
}
