<script setup lang="ts">
import { bitable } from "@lark-base-open/js-sdk";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  bindBatchEditProjection,
  bindPrintJob,
  bindStoredTemplateOrFallback,
  composeRenderedPrintPages,
  exportPrintJob,
  getPersistentTemplateData,
  installDataSourceEditingLifecycle,
  installDesignerPrintInterception,
  installDesignerSaveInterception,
  installDesignerWorkspaceChrome,
  installDesignerTemplatePanelSuppression,
  installDataSourceTerminology,
  isRenderedPrintJobCurrent,
  renderPrintJobPages,
  renderPrintJobCandidate,
  renderedPreviewHeight,
  renderedOutputPageCount,
  printRenderedPages,
  rememberCopiedDataSource,
  synchronizeBatchEditProjection,
  type DesignerElement,
} from "./engine/designer-adapter.ts";
import {
  getActiveSelection,
  getCurrentRecordIds,
  getFirstRecordId,
  sameContext,
  selectRecordIds,
  setPickedRecord,
  type FeishuSelection,
} from "./host/feishu-context.ts";
import { loadPrintJob } from "./host/bitable-gateway.ts";
import { canEditCurrentBase } from "./host/permission.ts";
import { templateRepository } from "./host/template-storage.ts";
import { isDetailLinkField, type PrintJob } from "./core/print-job.ts";
import {
  generateBlankTemplate,
  generateLabelTemplate,
  generateTemplate,
} from "./core/template-generator.ts";
import {
  commitBatchPrintSession,
  createSinglePrintSession,
  shouldExitBatchOnTemplateSwitch,
  summarizeBatch,
  type BatchPrintSession,
} from "./core/batch-print-session.ts";
import { prepareBatchCandidate } from "./core/batch-candidate-transaction.ts";
import { generateUuid } from "./core/uuid.ts";
import { buildSidebarAuthorizationUrl, checkSidebarPermission, classifySidebarPermission, clearSidebarToken, getTrialRenewalMessage, pollSidebarToken,
  readSidebarAuthCallbackMessage, readSidebarToken, saveSidebarToken, sidebarTokenStorageKey,
  SidebarAuthorizationError } from "./host/sidebar-authorization.ts";
import {
  createBatchRetryRequest,
  isBatchRetryRequestCurrent,
  type BatchRetryRequest,
} from "./core/batch-retry-request.ts";
import { commitBatchLayoutChange } from "./core/batch-layout-transaction.ts";
import { commitBatchTemplateEdit } from "./core/batch-template-edit.ts";
import { prepareTemplateCandidate } from "./core/template-candidate-transaction.ts";
import type { RenderedPrintJob } from "./engine/designer-adapter.ts";
import {
  buildDataSourceClipboardPayload,
  fieldDataSourceId,
  detailFieldDataSourceId,
  SYSTEM_PRINT_DATE_ID,
} from "./core/data-sources.ts";
import type { StoredTemplate, TemplateCollection } from "./core/template-repository.ts";
import {
  getBatchReadFailureFeedback,
} from "./components/batch-read-feedback.ts";
import { getBatchWorkspaceActionState } from "./components/batch-workspace-action-state.ts";
import { composeStatusLine, createFeedbackGate, durationFor } from "./components/status-feedback.ts";
import {
  describeError,
  feedbackText,
  feedbackTone,
  sanitizeForUser,
  type FeedbackCode,
  type FeedbackTone,
} from "./core/feedback-copy.ts";
import { normalizeTemplateName, orderTemplatesWithFirstDefault } from "./components/template-management.ts";
import {
  DESIGNER_COMPONENT_GROUPS,
  type DesignerComponentType,
} from "./components/designer-components.ts";
import {
  BATCH_LAYOUT_OPTIONS,
  ensureBatchLayout,
  getBatchLayoutMode,
  mergeEditedBaseTemplate,
  mergeEditedBatchLayout,
  type BatchLayoutMode,
} from "./components/template-layout-choice.ts";
import {
  TEMPLATE_CREATION_OPTIONS,
  type TemplateCreateKind,
} from "./components/template-creation-choice.ts";
import { getWorkspacePresentation } from "./components/workspace-presentation.ts";
import { fitDesignerZoom, fitPreviewPaper } from "./components/preview-fit.ts";
import {
  isExplicitLayerActionControl,
  restoreImplicitSelectionLayering,
  withoutImplicitSelectionLayering,
} from "./core/designer-selection.ts";
import {
  canEnterTemplateEdit,
  contextDecisionCancelStatusCode,
  EDITOR_PANELS,
  getTemplateDirtyState,
  getTemplateStatus,
  getWorkspaceSurface,
  initialWorkspaceMode,
  modeAfterDiscardForLoadRequest,
  shouldIgnorePendingSelectionChange,
  shouldGuardUnsavedNavigation,
  type EditorPanel,
  type TemplateStatus,
  type WorkspaceMode,
} from "./core/workspace.ts";

const designerRef = ref<DesignerElement | null>(null);
// 保存后重建画布期间引擎先渲染一帧"裸 @__duowei_render_* 变量"再注入渲染值；
// 该标志驱动画布遮罩，避免这帧中间态被用户看到。
const canvasRebinding = ref(false);
const previewSurfaceRef = ref<HTMLElement | null>(null);
const previewAvailableWidth = ref(0);
const selection = ref<FeishuSelection | null>(null);
const printJob = ref<PrintJob | null>(null);
const templateChecksum = ref<string | null>(null);
const storedTemplate = ref<StoredTemplate | null>(null);
const templateCollection = ref<TemplateCollection>({ templates: [], defaultId: null, revision: null });
const draftTemplateId = ref<string | null>(null);
const draftTemplateName = ref("");
const draftOriginId = ref<string | null>(null);
const templateFallback = ref(false);
const templateLoaded = ref(false);
const templateSaveAllowed = ref(false);
const templateDirty = ref(false);
const selectedTemplateId = ref<string | null>(null);
const decisionDialog = ref<"leave" | "reload" | "context" | null>(null);
const templateManagementDialog = ref<{ action: "rename" | "remove"; item: StoredTemplate } | null>(null);
const templateRenameInput = ref("");
const templateRenameInputRef = ref<HTMLInputElement | null>(null);
const templateManagementCardRef = ref<HTMLElement | null>(null);
const templateManagementCancelRef = ref<HTMLButtonElement | null>(null);
const pendingContext = ref<FeishuSelection | null>(null);
const pendingLoadRequest = ref<"current" | "batch" | "exit" | "records" | null>(null);
const pendingPreviewTemplateId = ref<string | null>(null);
const workspaceMode = ref<WorkspaceMode>(initialWorkspaceMode());
const activeEditorPanel = ref<EditorPanel>("data-sources");
const previewHtml = ref("");
const previewError = ref("");
const templateWarning = ref("");
const templateCreateError = ref("");
const lastTemplateCreateKind = ref<TemplateCreateKind>("automatic");
const batchRetryAvailable = ref(false);
const batchRetryRequest = ref<BatchRetryRequest | null>(null);
const designerReady = ref(false);
const batchSession = ref<BatchPrintSession>(createSinglePrintSession(null));
const renderedPages = ref<RenderedPrintJob | null>(null);
const batchPreviewStale = ref(false);
const status = ref("正在读取当前记录…");
// 与 status 配对的语气；决定图标、停留时长与是否允许被后续进度覆盖
const statusTone = ref<FeedbackTone>("progress");
const error = ref("");
const busy = ref(false);
const pageUuid = ref("");
const authState = ref<"checking" | "login" | "authorizing" | "error" | "entitlement" | "verified">("checking");
const authReason = ref<"missing" | "expired">("missing");
const authEntitlement = ref<"install" | "renew">("install");
const trialRenewalMessage = ref<string | null>(null);
const authError = ref("");
const authErrorKind = ref<"general" | "permissions">("general");
const authUrl = ref("");
const customerServiceUrl = "https://applink.feishu.cn/client/helpdesk/open?id=6872956746953736193&extra=%7B%22channel%22%3A14%2C%22created_at%22%3A1625715355%2C%22human_service%22%3Atrue%2C%22scenario_id%22%3A6937961311145984004%2C%22signature%22%3A%22198e2b031c4a268017d1bd7cfd6e7a97584d2b7f%22%7D";
const appManageUrl = "https://ldkj.feishu.cn/admin/appCenter/manage/cli_9feb186350fe900e";
const authFrameRef = ref<HTMLIFrameElement | null>(null);
const authInstallLinkRef = ref<HTMLAnchorElement | null>(null);
const authLoginButtonRef = ref<HTMLButtonElement | null>(null);
const authRetryButtonRef = ref<HTMLButtonElement | null>(null);
const authPermissionContactRef = ref<HTMLAnchorElement | null>(null);
const authCloseButtonRef = ref<HTMLButtonElement | null>(null);
const authEntitlementContactRef = ref<HTMLAnchorElement | null>(null);
const authEntitlementActionRef = ref<HTMLAnchorElement | null>(null);
const trialRenewalCloseRef = ref<HTMLButtonElement | null>(null);
const trialRenewalContactRef = ref<HTMLAnchorElement | null>(null);
const trialRenewalActionRef = ref<HTMLAnchorElement | null>(null);
const headerHelpRef = ref<HTMLAnchorElement | null>(null);
let trialRenewalReturnFocus: HTMLElement | null = null;
let authController: AbortController | null = null;
let authRevision = 0;
let authTenantKey: string | null = null;
type AuthAttempt = {
  uuid: string;
  tenantKey: string;
  revision: number;
  controller: AbortController;
  outcome: "pending" | "success" | "failure";
  returned: boolean;
  token: string | null;
};
let authAttempt: AuthAttempt | null = null;
const savingTemplate = ref(false);
const batchSavePreviewPending = ref(false);
// 多维表格编辑权限（Base 级）：默认按可编辑放行，探测完成后才置灰，避免 host 抖动把插件锁死
const canEditBase = ref(true);
const activeTemplateMenuId = ref<string | null>(null);
const newTemplateMenuOpen = ref(false);
const statusToastVisible = ref(false);
// 只读权限提示的文案；非空时以信息态上屏，不写 error 以免污染错误态语义
const readOnlyNotice = ref("");
const feedbackGate = createFeedbackGate();
let contextRevision = 0;
let candidateRender: Promise<RenderedPrintJob> | null = null;
let statusToastTimer: ReturnType<typeof setTimeout> | undefined;
let readOnlyNoticeTimer: ReturnType<typeof setTimeout> | undefined;
let batchProjectionSyncTimer: ReturnType<typeof setTimeout> | undefined;
let stopSelectionWatch: (() => void) | undefined;
let stopPermissionWatch: (() => void) | undefined;
let stopDataSourceTerminology: (() => void) | undefined;
let stopDataSourceEditingLifecycle: (() => void) | undefined;
let stopDesignerPrintInterception: (() => void) | undefined;
let stopDesignerSaveInterception: (() => void) | undefined;
let stopDesignerWorkspaceChrome: (() => void) | undefined;
let stopDesignerTemplatePanelSuppression: (() => void) | undefined;
let stopDesignerDirtyTracking: (() => void) | undefined;
let resolveDesignerReady: (() => void) | undefined;
let templateManagementReturnFocus: HTMLElement | null = null;
let explicitLayeringMutation = false;
const readyPromise = new Promise<void>((resolve) => { resolveDesignerReady = resolve; });
/**
 * 状态条的唯一写入口。
 * 警告/错误上屏后会被 gate 锁住，随后的进度文案不会把它顶掉，
 * 直到用户操作或提示自然收起（见 watch(status)）。
 */
function showStatus(text: string, tone: FeedbackTone = "info"): void {
  if (!text.trim()) return;
  if (!feedbackGate.accept(tone)) return;
  statusTone.value = tone;
  status.value = text;
}

function showCopy(code: FeedbackCode, params?: Record<string, string | number>): void {
  showStatus(feedbackText(code, params), feedbackTone(code));
}

const editorPanelLabels: Record<EditorPanel, string> = {
  "data-sources": "数据源",
  components: "组件",
};

const templateStatusLabels: Record<TemplateStatus, string> = {
  automatic: "自动模板",
  saved: "已保存",
  fallback: "只读副本",
  unsaved: "有未保存修改",
};

const templateStatus = computed<TemplateStatus>(() => getTemplateStatus({
  hasStoredTemplate: Boolean(storedTemplate.value) || templateFallback.value,
  canSave: templateSaveAllowed.value,
  dirty: templateDirty.value,
}));

const templateStatusLabel = computed(() => templateStatusLabels[templateStatus.value]);
const currentTemplateName = computed(() => draftTemplateId.value
  ? draftTemplateName.value
  : templateCollection.value.templates.find((item) => item.id === selectedTemplateId.value)?.name
    ?? (printJob.value?.table.name ? `${printJob.value.table.name} · 自动模板` : "自动模板"));
const visibleTemplateCount = computed(() => templateCollection.value.templates.length
  + ((!templateCollection.value.templates.length || selectedTemplateId.value === "automatic") ? 1 : 0));
const templateSelected = computed(() => templateLoaded.value && Boolean(selectedTemplateId.value));

// 展示层：默认模板永远排在最前（其余保持存储原序，不改存储）。
const orderedTemplates = computed(() => orderTemplatesWithFirstDefault(
  templateCollection.value.templates,
  templateCollection.value.defaultId,
));
type TemplateListEntry = { type: "auto" } | { type: "saved"; item: StoredTemplate };
const templateListEntries = computed<TemplateListEntry[]>(() => {
  const saved = orderedTemplates.value;
  const showAuto = !templateCollection.value.templates.length || selectedTemplateId.value === "automatic";
  const entries: TemplateListEntry[] = [];
  let cursor = 0;
  if (saved.length && saved[0].id === templateCollection.value.defaultId) {
    entries.push({ type: "saved", item: saved[0] }); // 默认已存模板置于全列表最上
    cursor = 1;
    if (showAuto) entries.push({ type: "auto" });
  } else if (showAuto) {
    entries.push({ type: "auto" });
  }
  for (; cursor < saved.length; cursor += 1) entries.push({ type: "saved", item: saved[cursor] });
  return entries;
});
const dataSourceSearch = ref("");
const copiedSourceId = ref("");
const fieldDataSources = computed(() => printJob.value?.table.fields ?? []);
const batchWorkspaceActions = computed(() => getBatchWorkspaceActionState({
  busy: busy.value,
  retryAvailable: batchRetryAvailable.value,
  workspaceMode: workspaceMode.value,
  templateLoaded: templateLoaded.value,
  hasRenderedPages: Boolean(renderedPages.value),
  session: batchSession.value,
  canEdit: canEditBase.value,
}));
// 阅读权限下统一禁用「会写多维表格」的操作按钮；导航、查看、关闭类按钮不在此列
const writeActionsDisabled = computed(() => busy.value || !canEditBase.value);
// 置灰按钮的悬浮说明；可编辑时为 undefined，title 属性不渲染
const writeActionsHint = computed(() => (canEditBase.value ? undefined : batchWorkspaceActions.value.outputBlockReason));
const renderedLayout = computed<"default" | "continuous" | "labels">(() =>
  renderedPages.value?.layout === "labels"
    ? "labels"
    : renderedPages.value?.layout === "continuous" ? "continuous" : "default");
const renderedLayoutLabel = computed(() => renderedLayout.value === "labels"
  ? "标签排版"
  : renderedLayout.value === "continuous" ? "连续排版" : "默认排版");
const currentBatchLayout = computed<BatchLayoutMode>(() => storedTemplate.value
  ? getBatchLayoutMode(storedTemplate.value.template)
  : renderedLayout.value);
const currentRecordLabel = computed(() => {
  return batchSession.value.mode === "batch"
    ? `已选 ${batchSession.value.committedRecordIds.length} 条`
    : "当前记录";
});
const isBatchMode = computed(() => batchWorkspaceActions.value.isBatchMode);
const workspaceSurface = computed(() => getWorkspaceSurface(workspaceMode.value, isBatchMode.value));
const presentation = computed(() => getWorkspacePresentation(workspaceSurface.value));
const showBatchRetry = computed(() => batchWorkspaceActions.value.retryVisible);
const hasSelectedRecord = computed(() => Boolean(printJob.value && printJob.value.documents.length));
const recordPickerLabel = computed(() => {
  if (isBatchMode.value) return "重新选择";
  return selection.value?.recordId ? "重选记录" : "选择记录";
});
const previewPaperWidth = computed(() => renderedPages.value?.canvasWidth ?? 794);
const previewPaperHeight = computed(() => renderedPages.value ? renderedPreviewHeight(renderedPages.value) : 1040);
const previewScale = computed(() => fitPreviewPaper(previewPaperWidth.value, previewAvailableWidth.value));
const previewPaperStyle = computed(() => ({
  width: `${previewPaperWidth.value * previewScale.value}px`,
  height: `${previewPaperHeight.value * previewScale.value}px`,
}));
const previewFrameStyle = computed(() => ({
  width: `${previewPaperWidth.value}px`,
  height: `${previewPaperHeight.value}px`,
  transform: `scale(${previewScale.value})`,
}));
watch(previewSurfaceRef, (surface, _, onCleanup) => {
  if (!surface) return;
  let frame = 0;
  const measure = () => {
    const style = getComputedStyle(surface);
    const next = Math.max(0,
      surface.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    // Ignore sub-pixel churn so writing the scaled paper size never re-triggers
    // the observer in a feedback loop when the sidebar width animates smaller.
    if (Math.abs(next - previewAvailableWidth.value) < 1) return;
    previewAvailableWidth.value = next;
  };
  measure();
  // Defer measurement to the next frame: the reactive style update must not run
  // synchronously inside the ResizeObserver callback, which is what produces
  // "ResizeObserver loop completed with undelivered notifications".
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(measure);
  });
  observer.observe(surface);
  onCleanup(() => {
    cancelAnimationFrame(frame);
    observer.disconnect();
  });
});
// 气泡内容：主行取结论、次行取原因，tone 决定图标与停留时长
const statusFeedback = computed(() => composeStatusLine({
  status: status.value,
  statusTone: statusTone.value,
  error: error.value,
  templateWarning: templateWarning.value,
  previewError: previewError.value,
  readOnly: readOnlyNotice.value,
  busy: busy.value,
  retryVisible: showBatchRetry.value,
  toastVisible: statusToastVisible.value,
}));
const showStatusFeedback = computed(() => statusFeedback.value.visible);
const statusLineTone = computed(() => statusFeedback.value.tone);
// 只有真错误用 role="alert"；权限与警告只是说明，用 role="status"
const statusLineError = computed(() => statusLineTone.value === "error");
// 空状态与弹窗的文案统一从 code 表取，模板里不再出现中文字面量
const emptyPreviewCopy = computed(() => ({
  title: previewError.value
    ? feedbackText("empty.preview.failed")
    : feedbackText("empty.preview.generating"),
  hint: previewError.value
    ? ""
    : templateLoaded.value
      ? feedbackText("empty.preview.paused")
      : feedbackText("empty.preview.reading"),
}));
const templateManagementCopy = computed(() => {
  const dialog = templateManagementDialog.value;
  if (!dialog) return { title: "", body: "" };
  return dialog.action === "rename"
    ? { title: feedbackText("dialog.rename.title"), body: feedbackText("dialog.rename.body") }
    : {
        title: feedbackText("dialog.remove.title"),
        body: feedbackText("dialog.remove.body", { name: dialog.item.name }),
      };
});
const decisionCopy = computed(() => {
  switch (decisionDialog.value) {
    case "leave":
      return {
        title: feedbackText("dialog.unsaved.leave.title"),
        body: feedbackText("dialog.unsaved.leave.body"),
      };
    case "reload":
      return {
        title: feedbackText("dialog.unsaved.reload.title"),
        body: feedbackText("dialog.unsaved.reload.body"),
      };
    case "context":
      return {
        title: feedbackText("dialog.unsaved.context.title"),
        body: feedbackText("dialog.unsaved.context.body"),
      };
    default:
      return { title: "", body: "" };
  }
});
const normalizedTemplateRename = computed(() => normalizeTemplateName(templateRenameInput.value));
const templateManagementConfirmDisabled = computed(() => {
  if (busy.value || !templateManagementDialog.value) return true;
  if (templateManagementDialog.value.action === "remove") return false;
  return !normalizedTemplateRename.value
    || normalizedTemplateRename.value === templateManagementDialog.value.item.name;
});

watch(status, () => {
  statusToastVisible.value = true;
  if (statusToastTimer) clearTimeout(statusToastTimer);
  statusToastTimer = setTimeout(() => {
    statusToastVisible.value = false;
    // 提示收起即解锁，避免一次错误永久挡住后续进度
    feedbackGate.release();
  }, durationFor(statusTone.value, status.value));
});

watch(selectedTemplateId, (templateId) => {
  if (!batchRetryRequest.value || batchRetryRequest.value.templateId === templateId) return;
  batchRetryRequest.value = null;
  batchRetryAvailable.value = false;
});

function closeTransientMenus() {
  activeTemplateMenuId.value = null;
  newTemplateMenuOpen.value = false;
}

function toggleTemplateMenu(id: string) {
  newTemplateMenuOpen.value = false;
  activeTemplateMenuId.value = activeTemplateMenuId.value === id ? null : id;
}

function toggleNewTemplateMenu() {
  activeTemplateMenuId.value = null;
  newTemplateMenuOpen.value = !newTemplateMenuOpen.value;
}

function handleGlobalPointerDown(event: PointerEvent) {
  // 用户已经动手，先前上屏的警告/错误可以退场，允许新的提示接替
  feedbackGate.release();
  const target = event.target;
  if (target instanceof Element && target.closest(".menu-anchor")) return;
  closeTransientMenus();
}

function handleGlobalKeydown(event: KeyboardEvent) {
  if (authState.value === "verified" && trialRenewalMessage.value) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeTrialRenewalNotice();
      return;
    }
    if (event.key === "Tab") {
      const controls = [trialRenewalCloseRef.value, trialRenewalContactRef.value, trialRenewalActionRef.value]
        .filter((control): control is HTMLButtonElement | HTMLAnchorElement => control !== null);
      const activeIndex = controls.findIndex((control) => control === document.activeElement);
      if (activeIndex < 0 || (event.shiftKey && activeIndex === 0)
        || (!event.shiftKey && activeIndex === controls.length - 1)) {
        event.preventDefault();
        (event.shiftKey ? controls[controls.length - 1] : controls[0])?.focus();
      }
    }
    return;
  }
  if (authState.value === "entitlement") {
    if (event.key === "Tab") {
      const first = authEntitlementContactRef.value;
      const last = authEntitlementActionRef.value;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !(active instanceof HTMLElement)
        || !active.closest(".authorization-overlay"))) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && (active === last || !(active instanceof HTMLElement)
        || !active.closest(".authorization-overlay"))) {
        event.preventDefault();
        first?.focus();
      }
    }
    if (event.key === "Escape") event.stopImmediatePropagation();
    return;
  }
  if (authState.value === "login" || authState.value === "error" || authState.value === "authorizing") {
    if (event.key === "Tab") {
      const active = document.activeElement;
      const outside = !(active instanceof HTMLElement)
        || !active.closest(".authorization-overlay, .authorization-frame-overlay");
      if (authState.value === "login") {
        if (event.shiftKey && (active === authInstallLinkRef.value || outside)) {
          event.preventDefault();
          authLoginButtonRef.value?.focus();
        } else if (!event.shiftKey && (active === authLoginButtonRef.value || outside)) {
          event.preventDefault();
          authInstallLinkRef.value?.focus();
        }
      } else if (authState.value === "error" && authErrorKind.value === "permissions") {
        const first = authPermissionContactRef.value;
        const last = authRetryButtonRef.value;
        if (event.shiftKey && (active === first || outside)) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && (active === last || outside)) {
          event.preventDefault();
          first?.focus();
        }
      } else if (outside) {
        event.preventDefault();
        if (authState.value === "authorizing") authCloseButtonRef.value?.focus();
        else authRetryButtonRef.value?.focus();
      }
    }
    if (event.key === "Escape") event.stopImmediatePropagation();
    return;
  }
  if (event.key !== "Escape") return;
  if (templateManagementDialog.value && !busy.value) closeTemplateManagementDialog();
  else closeTransientMenus();
}

async function waitForDesignerReady() {
  if (designerReady.value) return;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      readyPromise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("打印设计器初始化超时")), 15000);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function invalidateContext() {
  contextRevision += 1;
  selection.value = null;
  printJob.value = null;
  templateChecksum.value = null;
  storedTemplate.value = null;
  templateCollection.value = { templates: [], defaultId: null, revision: null };
  draftTemplateId.value = null;
  draftTemplateName.value = "";
  draftOriginId.value = null;
  templateFallback.value = false;
  templateLoaded.value = false;
  templateSaveAllowed.value = false;
  templateDirty.value = false;
  selectedTemplateId.value = null;
  decisionDialog.value = null;
  templateManagementDialog.value = null;
  templateRenameInput.value = "";
  templateManagementReturnFocus = null;
  pendingContext.value = null;
  pendingLoadRequest.value = null;
  previewHtml.value = "";
  previewError.value = "";
  templateWarning.value = "";
  batchRetryAvailable.value = false;
  batchRetryRequest.value = null;
  workspaceMode.value = initialWorkspaceMode();
  batchSession.value = createSinglePrintSession(null);
  renderedPages.value = null;
  batchPreviewStale.value = false;
  showCopy("status.load.recordSwitched");
}

async function assertCurrentContext(expected: FeishuSelection, revision: number) {
  if (revision !== contextRevision || !sameContext(expected, await getActiveSelection())) {
    throw new Error("当前记录、数据表或视图已切换，请重新读取");
  }
}

async function loadRecords(useBatchPicker = false) {
  if (useBatchPicker) {
    await loadBatchCandidate();
    return;
  }
  const revision = ++contextRevision;
  busy.value = true;
  error.value = "";
  batchRetryAvailable.value = false;
  if (!useBatchPicker) {
    batchRetryRequest.value = null;
    selection.value = null;
    printJob.value = null;
    templateChecksum.value = null;
    storedTemplate.value = null;
    templateCollection.value = { templates: [], defaultId: null, revision: null };
    draftTemplateId.value = null;
    draftTemplateName.value = "";
    draftOriginId.value = null;
    templateFallback.value = false;
    templateLoaded.value = false;
    templateSaveAllowed.value = false;
    templateDirty.value = false;
    selectedTemplateId.value = null;
    decisionDialog.value = null;
    templateManagementDialog.value = null;
    templateRenameInput.value = "";
    templateManagementReturnFocus = null;
    pendingContext.value = null;
    pendingLoadRequest.value = null;
    previewHtml.value = "";
    previewError.value = "";
    templateWarning.value = "";
    workspaceMode.value = initialWorkspaceMode();
    renderedPages.value = null;
    batchPreviewStale.value = false;
  }
  try {
    let active = await getActiveSelection();
    selection.value = active;
    let ids = getCurrentRecordIds(active);
    await assertCurrentContext(active, revision);
    if (!ids.length) {
      // 侧边栏宿主无「当前展开记录」，未显式选择时自动取数据表首条，免去每次选记录
      const first = await getFirstRecordId(active.tableId);
      if (first) {
        setPickedRecord({ tableId: active.tableId, viewId: active.viewId, recordId: first });
        active = { ...active, recordId: first };
        ids = [first];
        selection.value = active;
        await assertCurrentContext(active, revision);
      } else {
        // 侧边栏独有的「还没选过记录」入口，语义与主仓的「不是记录视图」不同，单独给拦截语气
        showStatus("先点击「选择记录」，勾选要打印的记录", "warning");
        return;
      }
    }
    const job = await loadPrintJob(active, ids);
    await assertCurrentContext(active, revision);
    batchSession.value = createSinglePrintSession(active.recordId);
    selection.value = active;
    printJob.value = job;
    await nextTick();
    await waitForDesignerReady();
    if (candidateRender) await candidateRender.catch(() => undefined);
    await assertCurrentContext(active, revision);
    await loadTemplateAndPreview(job, active, revision);
  } catch (cause) {
    if (revision === contextRevision) {
      error.value = sanitizeForUser(cause);
      showCopy("error.load.failed");
    }
  } finally {
    if (revision === contextRevision) busy.value = false;
  }
}

async function loadBatchCandidate(retryRequest?: BatchRetryRequest, preselectedIds?: string[]) {
  const revision = ++contextRevision;
  const previous = printJob.value;
  const designer = designerRef.value;
  let pending: Promise<RenderedPrintJob> | null = null;
  let previousDesignerTemplate: unknown = null;
  let savingSelection = false;
  busy.value = true;
  error.value = "";
  batchRetryAvailable.value = false;
  if (!retryRequest) batchRetryRequest.value = null;
  let candidateRequest = retryRequest ?? null;
  try {
    if (!designer || !previous || !templateLoaded.value) throw new Error("请先等待当前记录和模板加载完成");
    previousDesignerTemplate = getPersistentTemplateData(designer);
    const active = await getActiveSelection();
    await assertCurrentContext(active, revision);
    if (retryRequest && !isBatchRetryRequestCurrent(
      retryRequest,
      active,
      selectedTemplateId.value,
    )) {
      throw new Error("当前记录、数据表、视图或模板已变化，请重新选择打印记录");
    }
    const ids = retryRequest
      ? [...retryRequest.recordIds]
      : preselectedIds?.length
        ? [...preselectedIds]
        : await selectRecordIds(active);
    if (!retryRequest) await assertCurrentContext(active, revision);
    if (!ids.length) return;
    if (!candidateRequest) {
      if (!selectedTemplateId.value) throw new Error("请先选择打印模板");
      candidateRequest = createBatchRetryRequest(active, selectedTemplateId.value, ids);
    }
    const candidate = await prepareBatchCandidate({
      currentSession: batchSession.value,
      templateId: selectedTemplateId.value,
      requestedRecordIds: candidateRequest.recordIds,
      loadJob: (recordIds) => loadPrintJob(active, [...recordIds]),
      assertCurrent: () => assertCurrentContext(active, revision),
      renderJob: async (job) => {
        const canonical = storedTemplate.value?.template ?? previousDesignerTemplate;
        const mode = getBatchLayoutMode(canonical);
        const layout = ensureBatchLayout(
          canonical,
          mode,
          () => generateLabelTemplate(job),
          () => generateTemplate(job),
        );
        await bindPrintJob(designer, layout.effectiveTemplate, job);
        pending = renderPrintJobCandidate(
          designer, previous, job,
          (current, total) => { showStatus(`正在生成预览 ${current}/${total}`, "progress"); },
          () => revision === contextRevision,
        );
        candidateRender = pending;
        return pending;
      },
      composeRendered: composeRenderedPrintPages,
    });
    const context = { baseId: active.baseId, tableId: active.tableId };
    const existingId = storedTemplate.value?.id;
    const id = existingId ?? draftTemplateId.value ?? generateUuid();
    savingSelection = true;
    const updated = existingId
      ? await templateRepository.setBatchRecords(context, id, candidate.session.committedRecordIds,
        templateCollection.value.revision)
      : await templateRepository.upsert(context, previousDesignerTemplate, {
          id, name: currentTemplateName.value, expectedRevision: templateCollection.value.revision,
          savedBatchRecordIds: candidate.session.committedRecordIds,
        });
    await assertCurrentContext(active, revision);
    const saved = updated.templates.find((item) => item.id === id)!;
    templateCollection.value = updated;
    storedTemplate.value = saved;
    selectedTemplateId.value = id;
    draftTemplateId.value = null;
    draftOriginId.value = null;
    templateChecksum.value = saved.checksum;
    templateFallback.value = false;
    templateDirty.value = false;
    selection.value = active;
    printJob.value = candidate.job;
    batchSession.value = { ...candidate.session, templateId: id };
    renderedPages.value = candidate.rendered;
    previewHtml.value = candidate.previewHtml;
    batchPreviewStale.value = false;
    previewError.value = "";
    batchRetryRequest.value = null;
    workspaceMode.value = "preview";
    showCopy("status.batch.selectionSaved", { count: ids.length });
  } catch (cause) {
    if (revision === contextRevision) {
      if (designer && previous && previousDesignerTemplate) {
        try {
          await bindPrintJob(designer, previousDesignerTemplate, previous);
        } catch {
          // The committed preview remains available even if the hidden editor cannot be restored.
        }
      }
      const feedback = getBatchReadFailureFeedback(cause);
      batchRetryAvailable.value = savingSelection || feedback.retryAvailable;
      batchRetryRequest.value = batchRetryAvailable.value ? candidateRequest : null;
      if (savingSelection) {
        error.value = describeError(cause, "飞书存储写入失败");
        showCopy("warn.batch.selectionUnsaved");
      } else {
        error.value = feedback.error;
        showStatus(feedback.status, feedback.tone);
      }
    }
  } finally {
    if (candidateRender === pending) candidateRender = null;
    if (revision === contextRevision) busy.value = false;
  }
}

async function retryBatchCandidate() {
  const request = batchRetryRequest.value;
  if (!request || busy.value) return;
  await loadBatchCandidate(request);
}

async function exitBatchMode() {
  if (!isBatchMode.value || busy.value) return;
  const revision = ++contextRevision;
  const designer = designerRef.value;
  const previous = printJob.value;
  const previousDesignerTemplate = designerRef.value
    ? getPersistentTemplateData(designerRef.value)
    : null;
  let pending: Promise<RenderedPrintJob> | null = null;
  busy.value = true;
  error.value = "";
  batchRetryAvailable.value = false;
  batchRetryRequest.value = null;
  try {
    if (!designer || !previous) return;
    const active = await getActiveSelection();
    const ids = getCurrentRecordIds(active);
    if (!ids.length) throw new Error("尚未选择打印记录，请点击「选择记录」；原批次已保留");
    const job = await loadPrintJob(active, ids);
    await assertCurrentContext(active, revision);
    const canonical = storedTemplate.value?.template ?? previousDesignerTemplate;
    if (canonical) {
      const baseLayout = ensureBatchLayout(
        canonical,
        "default",
        () => generateLabelTemplate(job),
        () => generateTemplate(job),
      );
      await bindPrintJob(designer, baseLayout.effectiveTemplate, job);
    }
    pending = renderPrintJobCandidate(designer, previous, job, undefined,
      () => revision === contextRevision);
    candidateRender = pending;
    const rendered = await pending;
    await assertCurrentContext(active, revision);
    if (storedTemplate.value) {
      const updated = await templateRepository.setBatchRecords(
        { baseId: active.baseId, tableId: active.tableId },
        storedTemplate.value.id,
        [],
        templateCollection.value.revision,
      );
      templateCollection.value = updated;
      storedTemplate.value = updated.templates.find((item) => item.id === storedTemplate.value?.id) ?? null;
    }
    selection.value = active;
    printJob.value = job;
    batchSession.value = createSinglePrintSession(active.recordId);
    renderedPages.value = rendered;
    previewHtml.value = composeRenderedPrintPages(rendered);
    batchPreviewStale.value = false;
    previewError.value = "";
    workspaceMode.value = "preview";
    showCopy("status.batch.selectionCleared");
  } catch (cause) {
    if (revision === contextRevision) {
      if (designer && previous && previousDesignerTemplate) {
        try {
          await bindPrintJob(designer, previousDesignerTemplate, previous);
        } catch {
          // Keep the committed batch preview as the visible fallback.
        }
      }
      error.value = sanitizeForUser(cause);
      showCopy("warn.batch.returnFailed");
    }
  } finally {
    if (candidateRender === pending) candidateRender = null;
    if (revision === contextRevision) busy.value = false;
  }
}

async function loadTemplateAndPreview(
  job = printJob.value,
  active = selection.value,
  revision = contextRevision,
  requestedId?: string | null,
): Promise<boolean> {
  if (!designerRef.value || !job || !active) return false;
  busy.value = true;
  error.value = "";
  try {
    let collection: TemplateCollection = { templates: [], defaultId: null, revision: null };
    let warning: string | null = null;
    try {
      collection = await templateRepository.list({ baseId: active.baseId, tableId: active.tableId });
    } catch (cause) {
      warning = cause instanceof Error ? cause.message : "模板集合读取失败";
    }
    const id = requestedId === undefined ? collection.defaultId : requestedId;
    const stored = collection.templates.find((item) => item.id === id) ?? null;
    if (id && id !== "automatic" && !stored) throw new Error("所选模板已不存在，请重新加载");
    await assertCurrentContext(active, revision);
    let selectedJob = job;
    let savedBatch: BatchPrintSession | null = null;
    let batchRestoreWarning = "";
    if (stored?.savedBatchRecordIds?.length) {
      try {
        selectedJob = await loadPrintJob(active, stored.savedBatchRecordIds);
        await assertCurrentContext(active, revision);
        const committed = commitBatchPrintSession(createSinglePrintSession(active.recordId), {
          recordIds: stored.savedBatchRecordIds,
          summaries: summarizeBatch(selectedJob),
          templateId: stored.id,
        });
        if (!committed.ok) throw new Error(committed.message);
        savedBatch = committed.session;
      } catch (cause) {
        if (revision !== contextRevision) throw cause;
        selectedJob = job;
        batchRestoreWarning = cause instanceof Error ? cause.message : "保存的打印记录无法读取";
      }
    }
    const singleTemplate = stored
      ? ensureBatchLayout(
        stored.template,
        savedBatch ? getBatchLayoutMode(stored.template) : "default",
        () => generateLabelTemplate(selectedJob),
        () => generateTemplate(selectedJob),
      ).effectiveTemplate
      : undefined;
    const bindWarning = await bindStoredTemplateOrFallback(designerRef.value, singleTemplate, selectedJob);
    await assertCurrentContext(active, revision);
    warning ??= bindWarning;
    printJob.value = selectedJob;
    batchSession.value = savedBatch ?? createSinglePrintSession(active.recordId);
    templateCollection.value = collection;
    storedTemplate.value = warning ? null : stored;
    selectedTemplateId.value = warning ? "automatic" : stored?.id ?? "automatic";
    draftTemplateId.value = null;
    draftOriginId.value = null;
    templateFallback.value = Boolean(warning);
    templateChecksum.value = warning ? null : stored?.checksum ?? null;
    templateLoaded.value = true;
    templateSaveAllowed.value = !warning;
    templateDirty.value = false;
    captureTemplateBaseline();
    templateWarning.value = batchRestoreWarning
      ? `保存的打印记录暂时读不到：${sanitizeForUser(batchRestoreWarning)}；模板仍可用于当前记录`
      : warning
      ? `${sanitizeForUser(warning)}；原模板未覆盖，已改用自动模板`
      : "";
    renderedPages.value = null;
    previewHtml.value = "";
    if (warning) {
      showCopy("warn.template.legacyReadOnly");
    }
    previewHtml.value = "";
    previewError.value = "";
    try {
      const rendered = await renderPrintJobPages(designerRef.value, selectedJob);
      await assertCurrentContext(active, revision);
      renderedPages.value = rendered;
      previewHtml.value = composeRenderedPrintPages(rendered);
      batchPreviewStale.value = false;
    } catch (cause) {
      if (revision !== contextRevision) return false;
      previewError.value = describeError(cause, "打印预览生成失败");
      showCopy("status.preview.generateFailed");
    }
    return true;
  } catch (cause) {
    if (revision === contextRevision) {
      error.value = sanitizeForUser(cause);
      showCopy("error.template.load");
    }
    return false;
  } finally {
    if (revision === contextRevision) busy.value = false;
  }
}

let templateBaseline = "";

function readTemplateSnapshot() {
  if (!designerRef.value) return "";
  try {
    return JSON.stringify(getPersistentTemplateData(designerRef.value));
  } catch {
    return "";
  }
}

function captureTemplateBaseline(template?: unknown) {
  templateBaseline = template === undefined
    ? readTemplateSnapshot()
    : JSON.stringify(template);
  explicitLayeringMutation = false;
}

function isExplicitLayeringAction(event: Event): boolean {
  return (typeof event.composedPath === "function" ? event.composedPath() : [event.target])
    .some((item) => {
      if (!(item instanceof Element)) return false;
      return isExplicitLayerActionControl({
        tagName: item.tagName,
        role: item.getAttribute("role"),
        ariaLabel: item.getAttribute("aria-label"),
        title: item.getAttribute("title"),
        text: item.textContent,
      });
    });
}

function handleDocumentCapture(event: Event) {
  if (workspaceMode.value === "edit" && isExplicitLayeringAction(event)) {
    explicitLayeringMutation = true;
  }
}

function refreshTemplateDirtyState() {
  if (workspaceMode.value !== "edit") return templateDirty.value;
  templateDirty.value = getTemplateDirtyState({
    hasDraft: Boolean(draftTemplateId.value),
    baseline: templateBaseline,
    snapshot: withoutImplicitSelectionLayering(
      readTemplateSnapshot(),
      templateBaseline,
      explicitLayeringMutation,
    ),
    dirty: templateDirty.value,
  });
  return templateDirty.value;
}

async function flushBatchProjectionSync(): Promise<boolean> {
  if (batchProjectionSyncTimer) {
    clearTimeout(batchProjectionSyncTimer);
    batchProjectionSyncTimer = undefined;
  }
  if (workspaceSurface.value !== "batch-edit" || !designerRef.value) return false;
  try {
    const synchronized = await synchronizeBatchEditProjection(designerRef.value);
    refreshTemplateDirtyState();
    return synchronized;
  } catch (cause) {
    const syncError = cause instanceof Error ? cause : new Error("批量模板同步失败");
    error.value = sanitizeForUser(syncError);
    showCopy("warn.batch.conflict");
    throw syncError;
  }
}

function scheduleBatchProjectionSync() {
  if (workspaceSurface.value !== "batch-edit" || savingTemplate.value) return;
  if (batchProjectionSyncTimer) clearTimeout(batchProjectionSyncTimer);
  batchProjectionSyncTimer = setTimeout(() => {
    batchProjectionSyncTimer = undefined;
    if (!savingTemplate.value) void flushBatchProjectionSync().catch(() => undefined);
  }, 80);
}

function installDesignerDirtyTracking() {
  const designer = designerRef.value;
  if (!designer) return () => undefined;
  const liveEvents = ["input", "keyup"];
  const committedEvents = ["change", "focusout", "pointerup", "click", "drop"];
  const handleLiveInteraction = () => queueMicrotask(refreshTemplateDirtyState);
  const handleCommittedInteraction = () => setTimeout(() => {
    refreshTemplateDirtyState();
    scheduleBatchProjectionSync();
  }, 0);
  liveEvents.forEach((eventName) => designer.addEventListener(eventName, handleLiveInteraction));
  committedEvents.forEach((eventName) => designer.addEventListener(eventName, handleCommittedInteraction));
  return () => {
    liveEvents.forEach((eventName) => designer.removeEventListener(eventName, handleLiveInteraction));
    committedEvents.forEach((eventName) => designer.removeEventListener(eventName, handleCommittedInteraction));
  };
}

async function refreshPreview(): Promise<boolean> {
  if (!designerRef.value || !printJob.value) return false;
  const active = selection.value;
  const revision = contextRevision;
  busy.value = true;
  error.value = "";
  previewError.value = "";
  renderedPages.value = null;
  previewHtml.value = "";
  try {
    const rendered = await renderPrintJobPages(designerRef.value, printJob.value);
    if (active) await assertCurrentContext(active, revision);
    renderedPages.value = rendered;
    previewHtml.value = composeRenderedPrintPages(rendered);
    batchPreviewStale.value = false;
    return true;
  } catch (cause) {
    if (revision === contextRevision) {
      previewError.value = describeError(cause, "打印预览生成失败");
      previewHtml.value = "";
      showCopy("error.preview.refresh");
    }
    return false;
  } finally {
    if (revision === contextRevision) busy.value = false;
  }
}

function markDesignerReady() {
  designerReady.value = true;
  stopDataSourceTerminology?.();
  stopDataSourceEditingLifecycle?.();
  stopDesignerTemplatePanelSuppression?.();
  stopDesignerWorkspaceChrome?.();
  if (designerRef.value) {
    designerRef.value.setTheme?.("light");
    stopDataSourceTerminology = installDataSourceTerminology(designerRef.value);
    stopDataSourceEditingLifecycle = installDataSourceEditingLifecycle(designerRef.value, {
      onChange: refreshTemplateDirtyState,
      onError: (cause) => {
        error.value = sanitizeForUser(cause);
        showCopy("warn.template.dataSyncFailed");
      },
    });
    stopDesignerTemplatePanelSuppression = installDesignerTemplatePanelSuppression(window);
    stopDesignerWorkspaceChrome = installDesignerWorkspaceChrome(designerRef.value, window);
    stopDesignerDirtyTracking?.();
    stopDesignerDirtyTracking = installDesignerDirtyTracking();
  }
  resolveDesignerReady?.();
}

function handleDesignerLoadError(event: Event) {
  const cause = (event as CustomEvent<unknown>).detail;
  error.value = sanitizeForUser(cause);
  showCopy("error.designer.load");
}

async function previewOutput() {
  if (!designerRef.value || !printJob.value || !templateLoaded.value || !selection.value) return;
  await refreshPreview();
}

async function saveTemplate(options: { returnToPreview?: boolean; allowContextChange?: boolean } = {}): Promise<boolean> {
  if (!designerRef.value || !selection.value || !templateSaveAllowed.value
    || busy.value || (workspaceMode.value !== "edit" && !options.returnToPreview)) return false;
  closeTransientMenus();
  const active = selection.value;
  const revision = contextRevision;
  const batchEditing = isBatchMode.value;
  busy.value = true;
  savingTemplate.value = batchEditing;
  error.value = "";
  if (batchEditing) showStatus("正在保存模板…", "progress");
  try {
    if (!options.allowContextChange) await assertCurrentContext(active, revision);
    if (batchEditing) {
      // 读取持久化快照时会调和批量投影；保存不必重新加载可见画布。
      if (batchProjectionSyncTimer) {
        clearTimeout(batchProjectionSyncTimer);
        batchProjectionSyncTimer = undefined;
      }
    }
    const id = draftTemplateId.value ?? (selectedTemplateId.value === "automatic"
      ? generateUuid() : selectedTemplateId.value);
    if (!id) throw new Error("请先选择模板");
    const editedTemplate = restoreImplicitSelectionLayering(
      getPersistentTemplateData(designerRef.value),
      templateBaseline,
      explicitLayeringMutation,
    );
    const canonicalTemplate = draftTemplateId.value
      ? editedTemplate
      : storedTemplate.value?.template ?? editedTemplate;
    const persistentTemplate = batchEditing
      ? mergeEditedBatchLayout(canonicalTemplate, editedTemplate, currentBatchLayout.value)
      : mergeEditedBaseTemplate(canonicalTemplate, editedTemplate);
    const persist = async () => {
      const updated = await templateRepository.upsert(
        { baseId: active.baseId, tableId: active.tableId },
        persistentTemplate,
        {
          id, name: currentTemplateName.value, expectedRevision: templateCollection.value.revision,
          // 带图片的模板分片多、批量保存耗时长，分批进度让「还在保存」可见，避免误判卡死。
          onProgress: (done, total) => {
            if (done < total) showStatus(`正在保存模板 ${done}/${total}`, "progress");
          },
        },
      );
      if (!options.allowContextChange) await assertCurrentContext(active, revision);
      return updated;
    };
    let renderedBatch: RenderedPrintJob | null = null;
    let renderFailure: Error | null = null;
    let updated: TemplateCollection;
    if (batchEditing) {
      if (!printJob.value || !renderedPages.value) throw new Error("当前批量预览尚未准备好，不能保存模板");
      const result = await commitBatchTemplateEdit({
        previousRendered: renderedPages.value,
        persist,
        // 落库成功后先显示预览加载态，再在隐藏画布上逐条渲染。
        render: async () => {
          batchSavePreviewPending.value = true;
          workspaceMode.value = "preview";
          await nextTick();
          return renderPrintJobPages(designerRef.value!, printJob.value!, undefined,
            () => revision === contextRevision);
        },
      });
      updated = result.saved;
      renderedBatch = result.rendered;
      if (!result.ok) renderFailure = result.error;
    } else {
      updated = await persist();
    }
    const saved = updated.templates.find((item) => item.id === id)!;
    templateCollection.value = updated;
    selectedTemplateId.value = id;
    draftTemplateId.value = null;
    draftOriginId.value = null;
    templateChecksum.value = saved.checksum;
    storedTemplate.value = saved;
    templateFallback.value = false;
    templateDirty.value = false;
    templateCreateError.value = "";
    let canvasRebindFailed = false;
    if (!batchEditing && printJob.value && designerRef.value) {
      // 保存会把画布规范化（表格行转存为模板行、清掉运行时记录值）。用落库结果
      // 重建一次画布，让"保存后看到的"与"重新打开看到的"保持一致，避免模板内容
      // 实际已丢失却要等到下次重载才暴露。
      canvasRebinding.value = true;
      try {
        const rebound = ensureBatchLayout(
          saved.template,
          getBatchLayoutMode(saved.template),
          () => generateLabelTemplate(printJob.value!),
          () => generateTemplate(printJob.value!),
        ).effectiveTemplate;
        // 先等遮罩上屏再 loadTemplateData，确保中间帧被遮住；绑定完成后再等一帧，
        // 让 setVariables 注入的最终内容先渲染出来。
        await nextTick();
        await bindPrintJob(designerRef.value, rebound, printJob.value);
        await nextTick();
      } catch (cause) {
        canvasRebindFailed = true;
        const detail = describeError(cause, "编辑画布没能重新加载");
        templateWarning.value = `模板已保存，但编辑画布未与存储同步：${detail}`;
      } finally {
        canvasRebinding.value = false;
      }
    }
    // The editor can keep a bound runtime projection after persistence. Compare
    // future edits with that same live projection, not the stored canonical data.
    // 画布重建失败时以落库模板为基线，让画布差异显示为未保存修改。
    captureTemplateBaseline(canvasRebindFailed ? saved.template : undefined);
    showCopy("status.save.saved");
    if (batchEditing && renderFailure) {
      batchPreviewStale.value = true;
      error.value = sanitizeForUser(renderFailure);
      showCopy("status.save.previewStale");
      return false;
    }
    if (renderedBatch) {
      const nextPreviewHtml = composeRenderedPrintPages(renderedBatch);
      renderedPages.value = renderedBatch;
      previewHtml.value = nextPreviewHtml;
      previewError.value = "";
      batchPreviewStale.value = false;
      workspaceMode.value = "preview";
      showCopy("status.save.batchRefreshed", { count: batchSession.value.committedRecordIds.length });
    } else if (options.returnToPreview) {
      workspaceMode.value = "preview";
    }
    return true;
  } catch (cause) {
    if (revision === contextRevision) {
      error.value = sanitizeForUser(cause);
      showCopy("status.save.failed");
    }
    return false;
  } finally {
    batchSavePreviewPending.value = false;
    savingTemplate.value = false;
    busy.value = false;
  }
}

function templateLayoutLabel(template: unknown) {
  const mode = getBatchLayoutMode(template);
  return BATCH_LAYOUT_OPTIONS.find((option) => option.kind === mode)?.label ?? "默认排版";
}

async function createTemplate(
  kind: TemplateCreateKind = "automatic",
) {
  if (workspaceMode.value !== "preview" || !designerRef.value || !printJob.value
      || !selection.value || !templateLoaded.value || busy.value) return;
  closeTransientMenus();
  const designer = designerRef.value;
  const previousJob = printJob.value;
  let job = previousJob;
  const active = selection.value;
  const revision = contextRevision;
  const draftId = generateUuid();
  const exitsOwnedBatch = shouldExitBatchOnTemplateSwitch(batchSession.value, draftId);
  lastTemplateCreateKind.value = kind;
  busy.value = true;
  error.value = "";
  templateCreateError.value = "";
  try {
    if (exitsOwnedBatch) {
      const currentIds = getCurrentRecordIds(active);
      if (!currentIds.length) throw new Error("当前记录不可用；原批次已保留");
      job = await loadPrintJob(active, currentIds);
      await assertCurrentContext(active, revision);
    }
    const initialTemplate = kind === "blank"
      ? generateBlankTemplate(job)
      : generateTemplate(job);
    const previousTemplate = getPersistentTemplateData(designer);
    const candidate = await prepareTemplateCandidate({
      template: initialTemplate,
      load: async (candidate) => {
        await bindPrintJob(designer, candidate, job);
        await assertCurrentContext(active, revision);
      },
      render: async () => {
        const rendered = await renderPrintJobPages(
          designer,
          job,
          undefined,
          () => revision === contextRevision,
        );
        await assertCurrentContext(active, revision);
        return rendered;
      },
      restore: async () => {
        if (revision !== contextRevision) return;
        await bindPrintJob(designer, previousTemplate, previousJob);
      },
    });
    if (exitsOwnedBatch) {
      printJob.value = job;
      batchSession.value = createSinglePrintSession(active.recordId);
      renderedPages.value = candidate.rendered;
      previewHtml.value = composeRenderedPrintPages(candidate.rendered);
      batchPreviewStale.value = false;
    }
    draftOriginId.value = selectedTemplateId.value;
    draftTemplateId.value = draftId;
    const prefix = kind === "blank" ? "空白模板" : "自动模板";
    draftTemplateName.value = `${prefix} ${templateCollection.value.templates.length + 1}`;
    selectedTemplateId.value = draftTemplateId.value;
    templateDirty.value = true;
    captureTemplateBaseline();
    workspaceMode.value = "edit";
    activeEditorPanel.value = "data-sources";
    const createdCopy = kind === "blank"
      ? "status.template.createDraftBlank"
      : "status.template.createDraftAuto";
    if (exitsOwnedBatch) showCopy("status.template.createdFromBatch", { result: feedbackText(createdCopy) });
    else showCopy(createdCopy);
  } catch (cause) {
    const reason = sanitizeForUser(cause);
    error.value = reason;
    templateCreateError.value = reason;
    showCopy("error.template.create");
  } finally {
    busy.value = false;
  }
}

async function changeBatchLayout(mode: BatchLayoutMode) {
  if (!isBatchMode.value || !designerRef.value || !printJob.value || !selection.value) return;
  if (!storedTemplate.value || selectedTemplateId.value === "automatic" || draftTemplateId.value) {
    showCopy("warn.template.saveFirst");
    return;
  }
  if (mode === currentBatchLayout.value) return;
  if (busy.value) return;
  if (workspaceMode.value === "edit" && refreshTemplateDirtyState()) {
    showCopy("warn.template.saveFirstForSwitch");
    return;
  }

  const designer = designerRef.value;
  const job = printJob.value;
  const active = selection.value;
  const revision = contextRevision;
  const previous = storedTemplate.value;
  const previousMode = getBatchLayoutMode(previous.template);
  const previousLayout = ensureBatchLayout(
    previous.template,
    previousMode,
    () => generateLabelTemplate(job),
    () => generateTemplate(job),
  );
  const candidate = ensureBatchLayout(
    previous.template,
    mode,
    () => generateLabelTemplate(job),
    () => generateTemplate(job),
  );
  const wasEditing = workspaceMode.value === "edit";
  busy.value = true;
  error.value = "";
  try {
    const committed = await commitBatchLayoutChange({
      applyCandidate: () => bindPrintJob(designer, candidate.effectiveTemplate, job),
      renderCandidate: async () => {
        const rendered = await renderPrintJobPages(
          designer,
          job,
          undefined,
          () => revision === contextRevision,
        );
        await assertCurrentContext(active, revision);
        return rendered;
      },
      prepareEditableProjection: wasEditing
        ? () => bindBatchEditProjection(designer, candidate.effectiveTemplate, job, mode)
        : undefined,
      persistCandidate: async () =>
        templateRepository.upsert(
          { baseId: active.baseId, tableId: active.tableId },
          candidate.persistentTemplate,
          {
            id: previous.id,
            name: previous.name,
            expectedRevision: templateCollection.value.revision,
          },
        ),
      restoreCommitted: async () => {
        if (revision !== contextRevision) return;
        await bindPrintJob(designer, previousLayout.effectiveTemplate, job);
        if (wasEditing) {
          await bindBatchEditProjection(designer, previousLayout.effectiveTemplate, job, previousMode);
        }
      },
    });
    await assertCurrentContext(active, revision);
    const updated = committed.saved;
    const saved = updated.templates.find((item) => item.id === previous.id);
    if (!saved) throw new Error("批量排版已保存但模板目录未返回当前模板");
    templateCollection.value = updated;
    storedTemplate.value = saved;
    templateChecksum.value = saved.checksum;
    renderedPages.value = committed.rendered;
    previewHtml.value = composeRenderedPrintPages(committed.rendered);
    previewError.value = "";
    batchPreviewStale.value = false;
    if (wasEditing) {
      captureTemplateBaseline();
      templateDirty.value = false;
    }
    showCopy("status.template.layoutChanged", {
      layout: BATCH_LAYOUT_OPTIONS.find((item) => item.kind === mode)?.label ?? "默认排版",
    });
  } catch (cause) {
    error.value = sanitizeForUser(cause);
    showCopy("warn.template.layoutUnchanged");
  } finally {
    if (revision === contextRevision) busy.value = false;
  }
}

async function selectTemplate(id: string): Promise<boolean> {
  if (workspaceMode.value !== "preview" || !templateLoaded.value
    || !selection.value || !designerRef.value
    || !printJob.value || busy.value) return false;
  closeTransientMenus();
  const designer = designerRef.value;
  const previousJob = printJob.value;
  let job = previousJob;
  const active = selection.value;
  const revision = contextRevision;
  const target = id === "automatic"
    ? null
    : templateCollection.value.templates.find((item) => item.id === id) ?? null;
  busy.value = true;
  error.value = "";
  previewError.value = "";
  templateCreateError.value = "";
  try {
    if (id !== "automatic" && !target) throw new Error("所选模板已不存在，请重新加载");
    let savedIds = target?.savedBatchRecordIds ?? [];
    let restoreWarning = "";
    const keepingCurrentBatch = batchSession.value.mode === "batch" && batchSession.value.templateId === id;
    if (savedIds.length) {
      try {
        job = keepingCurrentBatch && savedIds.join("\u0000") === batchSession.value.committedRecordIds.join("\u0000")
          ? previousJob : await loadPrintJob(active, savedIds);
        await assertCurrentContext(active, revision);
      } catch (cause) {
        if (revision !== contextRevision) throw cause;
        savedIds = [];
        restoreWarning = cause instanceof Error ? cause.message : "保存的打印记录无法读取";
      }
    }
    if (!savedIds.length && batchSession.value.mode === "batch") {
      const currentIds = getCurrentRecordIds(active);
      if (!currentIds.length) throw new Error("当前记录不可用；原批次已保留");
      job = await loadPrintJob(active, currentIds);
      await assertCurrentContext(active, revision);
    }
    const previousTemplate = getPersistentTemplateData(designer);
    const canonicalTemplate = target?.template ?? generateTemplate(job);
    const selectedMode = savedIds.length
      ? getBatchLayoutMode(canonicalTemplate) : "default";
    const explicitTemplate = ensureBatchLayout(
      canonicalTemplate,
      selectedMode,
      () => generateLabelTemplate(job),
      () => generateTemplate(job),
    ).effectiveTemplate;
    const candidate = await prepareTemplateCandidate({
      template: explicitTemplate,
      load: async (template) => {
        await bindPrintJob(designer, template, job);
        await assertCurrentContext(active, revision);
      },
      render: async () => {
        const rendered = await renderPrintJobPages(
          designer,
          job,
          undefined,
          () => revision === contextRevision,
        );
        await assertCurrentContext(active, revision);
        return rendered;
      },
      restore: async () => {
        if (revision !== contextRevision) return;
        await bindPrintJob(designer, previousTemplate, previousJob);
      },
    });
    printJob.value = job;
    if (savedIds.length) {
      const committed = commitBatchPrintSession(createSinglePrintSession(active.recordId), {
        recordIds: savedIds, summaries: summarizeBatch(job), templateId: id,
      });
      if (!committed.ok) throw new Error(committed.message);
      batchSession.value = committed.session;
    } else {
      batchSession.value = createSinglePrintSession(active.recordId);
    }
    storedTemplate.value = target;
    selectedTemplateId.value = id;
    draftTemplateId.value = null;
    draftTemplateName.value = "";
    draftOriginId.value = null;
    templateFallback.value = false;
    templateChecksum.value = target?.checksum ?? null;
    templateSaveAllowed.value = true;
    templateDirty.value = false;
    captureTemplateBaseline();
    templateWarning.value = restoreWarning
      ? `当前模板保存的打印记录暂时读不到：${sanitizeForUser(restoreWarning)}；已显示当前记录`
      : "";
    renderedPages.value = candidate.rendered;
    previewHtml.value = composeRenderedPrintPages(candidate.rendered);
    batchPreviewStale.value = false;
    if (restoreWarning) {
      showCopy("warn.template.recordsUnavailable");
    }
    return true;
  } catch (cause) {
    if (revision === contextRevision) {
      error.value = sanitizeForUser(cause);
      showCopy("warn.template.switchFailed");
    }
    return false;
  } finally {
    if (revision === contextRevision) busy.value = false;
  }
}

async function updateDirectory(
  action: "rename" | "remove" | "default",
  item: StoredTemplate,
  renameTo?: string,
): Promise<boolean> {
  if (workspaceMode.value !== "preview" || !selection.value || busy.value) return false;
  closeTransientMenus();
  const active = selection.value;
  const revision = contextRevision;
  let nextSelection: string | null = null;
  busy.value = true;
  error.value = "";
  try {
    await assertCurrentContext(active, revision);
    const context = { baseId: active.baseId, tableId: active.tableId };
    const expected = templateCollection.value.revision;
    const updated = action === "rename"
      ? await templateRepository.rename(context, item.id, renameTo!, expected)
      : action === "remove"
        ? await templateRepository.remove(context, item.id, expected)
        : await templateRepository.setDefault(context, item.id, expected);
    await assertCurrentContext(active, revision);
    templateCollection.value = updated;
    if (action === "remove" && selectedTemplateId.value === item.id) {
      nextSelection = updated.defaultId ?? "automatic";
    }
  } catch (cause) {
    error.value = sanitizeForUser(cause);
    showCopy("error.directory.update");
    return false;
  } finally {
    busy.value = false;
  }
  if (nextSelection) return selectTemplate(nextSelection);
  return true;
}

async function requestDirectoryAction(action: "rename" | "remove" | "default", item: StoredTemplate) {
  const activeElement = document.activeElement;
  templateManagementReturnFocus = activeElement instanceof HTMLElement
    ? activeElement.closest(".template-directory-row")?.querySelector<HTMLElement>(".template-more-button") ?? null
    : null;
  closeTransientMenus();
  if (action === "default") {
    templateManagementReturnFocus = null;
    await updateDirectory(action, item);
    return;
  }
  templateManagementDialog.value = { action, item };
  templateRenameInput.value = action === "rename" ? item.name : "";
  if (action === "rename") {
    await nextTick();
    templateRenameInputRef.value?.focus();
    templateRenameInputRef.value?.select();
  } else {
    await nextTick();
    templateManagementCancelRef.value?.focus();
  }
}

function requestTemplateSelection(id: string) {
  if (selectedTemplateId.value === id) return;
  if (shouldGuardUnsavedNavigation(refreshTemplateDirtyState())) {
    pendingPreviewTemplateId.value = id;
    decisionDialog.value = "leave";
    showCopy("warn.template.unsavedBeforeSwitch");
    return;
  }
  void selectTemplate(id);
}

function closeTemplateManagementDialog() {
  if (busy.value) return;
  const returnFocus = templateManagementReturnFocus;
  templateManagementDialog.value = null;
  templateRenameInput.value = "";
  templateManagementReturnFocus = null;
  void nextTick(() => {
    if (returnFocus?.isConnected) returnFocus.focus();
  });
}

function trapTemplateManagementFocus(event: KeyboardEvent) {
  const dialog = templateManagementCardRef.value;
  if (!dialog) return;
  const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
    'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
  ));
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

async function confirmTemplateManagement() {
  const dialog = templateManagementDialog.value;
  if (!dialog || templateManagementConfirmDisabled.value) return;
  const completed = await updateDirectory(
    dialog.action,
    dialog.item,
    dialog.action === "rename" ? normalizedTemplateRename.value! : undefined,
  );
  if (completed) closeTemplateManagementDialog();
}

async function enterEditMode() {
  if (isBatchMode.value && !renderedPages.value) {
    showCopy("warn.batch.previewPending");
    return;
  }
  if (!canEnterTemplateEdit({
    templateLoaded: templateLoaded.value,
    templateSelected: templateSelected.value,
  })) {
    showCopy("warn.template.noneSelected");
    return;
  }
  closeTransientMenus();
  const designer = designerRef.value;
  const job = printJob.value;
  const active = selection.value;
  const revision = contextRevision;
  if (!designer || !job) return;
  busy.value = true;
  error.value = "";
  try {
    const persistentTemplate = getPersistentTemplateData(designer);
    const canvasWidth = Number((persistentTemplate.canvasSize as { width?: unknown } | undefined)?.width);
    const editTemplate = {
      ...persistentTemplate,
      zoom: fitDesignerZoom(canvasWidth, designer.clientWidth, Number(persistentTemplate.zoom) || 1),
    };
    if (isBatchMode.value) {
      await bindBatchEditProjection(designer, editTemplate, job, renderedLayout.value);
    } else {
      await bindPrintJob(designer, editTemplate, job);
    }
    if (active) await assertCurrentContext(active, revision);
    workspaceMode.value = "edit";
    activeEditorPanel.value = "data-sources";
    // The designer opens its floating properties panel over the right side of
    // the paper. Start with it closed so the fitted sheet is actually visible.
    await nextTick();
    window.dispatchEvent(new Event("designer:close-properties-panel"));
    captureTemplateBaseline();
  } catch (cause) {
    try {
      await bindPrintJob(designer, getPersistentTemplateData(designer), job);
    } catch {
      // The committed preview remains visible even if the hidden designer cannot be restored.
    }
    error.value = sanitizeForUser(cause);
    showCopy("warn.edit.failed");
  } finally {
    if (revision === contextRevision) busy.value = false;
  }
}

async function applyPreviewMode(): Promise<boolean> {
  const refreshed = await refreshPreview();
  if (refreshed && workspaceMode.value === "edit") {
    workspaceMode.value = "preview";
  }
  return refreshed;
}

async function restoreBatchEditBaseline(): Promise<boolean> {
  if (!isBatchMode.value || !designerRef.value || !printJob.value) return false;
  const active = selection.value;
  const revision = contextRevision;
  busy.value = true;
  error.value = "";
  let baselineRestored = false;
  try {
    const storedEffective = storedTemplate.value
      ? ensureBatchLayout(
        storedTemplate.value.template,
        getBatchLayoutMode(storedTemplate.value.template),
        () => generateLabelTemplate(printJob.value!),
        () => generateTemplate(printJob.value!),
      ).effectiveTemplate
      : undefined;
    const warning = await bindStoredTemplateOrFallback(
      designerRef.value,
      storedEffective,
      printJob.value,
    );
    if (warning) throw new Error(warning);
    if (draftTemplateId.value) {
      selectedTemplateId.value = draftOriginId.value ?? "automatic";
      draftTemplateId.value = null;
      draftTemplateName.value = "";
      draftOriginId.value = null;
    }
    templateDirty.value = false;
    captureTemplateBaseline();
    baselineRestored = true;
    if (batchPreviewStale.value) {
      const rendered = await renderPrintJobPages(
        designerRef.value,
        printJob.value,
        undefined,
        () => revision === contextRevision,
      );
      if (active) await assertCurrentContext(active, revision);
      renderedPages.value = rendered;
      previewHtml.value = composeRenderedPrintPages(rendered);
      previewError.value = "";
      batchPreviewStale.value = false;
    }
    workspaceMode.value = "preview";
    showCopy("status.edit.discarded");
    return true;
  } catch (cause) {
    error.value = sanitizeForUser(cause);
    showCopy(baselineRestored ? "warn.edit.discardedStale" : "warn.template.draftKept");
    return false;
  } finally {
    busy.value = false;
  }
}

async function refreshStaleBatchPreview(): Promise<boolean> {
  if (!isBatchMode.value || !designerRef.value || !printJob.value || !renderedPages.value) return false;
  const active = selection.value;
  const revision = contextRevision;
  busy.value = true;
  error.value = "";
  try {
    const rendered = await renderPrintJobPages(
      designerRef.value,
      printJob.value,
      undefined,
      () => revision === contextRevision,
    );
    if (active) await assertCurrentContext(active, revision);
    renderedPages.value = rendered;
    previewHtml.value = composeRenderedPrintPages(rendered);
    previewError.value = "";
    batchPreviewStale.value = false;
    workspaceMode.value = "preview";
    showCopy("status.preview.batchRefreshed", {
      count: batchSession.value.committedRecordIds.length,
    });
    return true;
  } catch (cause) {
    error.value = sanitizeForUser(cause);
    showCopy("warn.preview.kept");
    return false;
  } finally {
    busy.value = false;
  }
}

function requestPreviewMode() {
  closeTransientMenus();
  if (workspaceMode.value !== "edit") {
    void refreshPreview();
    return;
  }
  if (shouldGuardUnsavedNavigation(refreshTemplateDirtyState())) {
    decisionDialog.value = "leave";
    return;
  }
  if (isBatchMode.value) {
    if (batchPreviewStale.value) {
      void refreshStaleBatchPreview();
      return;
    }
    workspaceMode.value = "preview";
    return;
  }
  void applyPreviewMode();
}

function requestTemplateReload() {
  closeTransientMenus();
  if (shouldGuardUnsavedNavigation(refreshTemplateDirtyState())) {
    decisionDialog.value = "reload";
    return;
  }
  void loadTemplateAndPreview(printJob.value, selection.value, contextRevision,
    selectedTemplateId.value === "automatic" ? null : selectedTemplateId.value);
}

/**
 * 统一记录选择入口：官方选择器选 1 条走单条流程，选多条进入批量流程。
 * 存在未保存模板草稿时先弹决策框处理，避免静默丢弃编辑；
 * 空态直接多选时先加载首条建立记录与模板上下文，成功后自动衔接批量。
 * 选择器打开期间保持 busy 锁定入口，防止重复调用官方选择器导致
 * 前一个挑选会话被悬置（批量「重新选择」失效的来源）；
 * 批量直通分支不移动单条锚点，退出批量仍回到原单条记录；
 * 批量模式下单选视为退回单条，走退出批量清除模板保存的批次记录，
 * 避免旧 savedBatchRecordIds 被立即恢复而覆盖刚选记录。
 */
async function chooseRecords() {
  if (busy.value) {
    showCopy("hint.busy");
    return;
  }
  if (shouldGuardUnsavedNavigation(refreshTemplateDirtyState())) {
    pendingContext.value = null;
    pendingLoadRequest.value = "records";
    decisionDialog.value = "context";
    return;
  }
  busy.value = true;
  let active: FeishuSelection;
  let ids: string[];
  try {
    active = await getActiveSelection();
    ids = await selectRecordIds(active);
  } catch (cause) {
    busy.value = false;
    error.value = sanitizeForUser(cause);
    showCopy("error.batch.readFailed");
    return;
  }
  if (!ids.length) {
    busy.value = false;
    return;
  }
  if (ids.length === 1) {
    setPickedRecord({ tableId: active.tableId, viewId: active.viewId, recordId: ids[0] });
    if (isBatchMode.value) {
      // 批量模式下单选等价于「清除模板保存的打印记录并返回该条」：
      // 必须先清除 savedBatchRecordIds，否则单条加载会恢复旧批次。
      busy.value = false;
      void exitBatchMode();
      return;
    }
    void loadRecords(false);
    return;
  }
  if (designerRef.value && printJob.value && templateLoaded.value) {
    void loadBatchCandidate(undefined, ids);
    return;
  }
  setPickedRecord({ tableId: active.tableId, viewId: active.viewId, recordId: ids[0] });
  void (async () => {
    await loadRecords(false);
    if (printJob.value && templateLoaded.value && selectedTemplateId.value) {
      await loadBatchCandidate(undefined, ids);
    }
  })();
}

function requestExitBatch() {
  if (!isBatchMode.value) return;
  if (shouldGuardUnsavedNavigation(refreshTemplateDirtyState())) {
    pendingLoadRequest.value = "exit";
    decisionDialog.value = "context";
    return;
  }
  void exitBatchMode();
}
function cancelAuthorization() {
  authRevision += 1;
  authController?.abort();
  authController = null;
  authAttempt = null;
}

function closeTrialRenewalNotice() {
  const returnFocus = trialRenewalReturnFocus;
  trialRenewalReturnFocus = null;
  trialRenewalMessage.value = null;
  void nextTick(() => {
    if (returnFocus?.isConnected) returnFocus.focus();
    else headerHelpRef.value?.focus();
  });
}

async function verifySidebarToken(token: string, tenantKey: string, revision: number, signal: AbortSignal) {
  try {
    const permission = await checkSidebarPermission(token, signal);
    if (revision !== authRevision || signal.aborted) return;
    authUrl.value = "";
    authError.value = "";
    const entitlement = classifySidebarPermission(permission);
    if (entitlement === "allowed") {
      trialRenewalMessage.value = getTrialRenewalMessage(permission);
      authState.value = "verified";
    }
    else {
      trialRenewalMessage.value = null;
      authEntitlement.value = entitlement;
      authState.value = "entitlement";
    }
  } catch (cause) {
    if (revision !== authRevision || signal.aborted) return;
    authUrl.value = "";
    if (cause instanceof SidebarAuthorizationError && cause.code === 99991663) {
      clearSidebarToken(window.localStorage, tenantKey);
      authReason.value = "expired";
      authError.value = "";
      authErrorKind.value = "general";
      authState.value = "login";
      return;
    }
    authError.value = "权限校验失败，请稍后重试";
    authErrorKind.value = "permissions";
    authState.value = "error";
  }
}

async function checkStoredSidebarToken() {
  cancelAuthorization();
  authTenantKey = null;
  authState.value = "checking";
  trialRenewalMessage.value = null;
  authError.value = "";
  authErrorKind.value = "general";
  const controller = new AbortController();
  authController = controller;
  const revision = authRevision;
  try {
    const tenantKey = await bitable.bridge.getTenantKey();
    if (revision !== authRevision || controller.signal.aborted) return;
    sidebarTokenStorageKey(tenantKey);
    authTenantKey = tenantKey;
    const token = readSidebarToken(window.localStorage, tenantKey);
    if (!token) {
      authReason.value = "missing";
      authState.value = "login";
      return;
    }
    await verifySidebarToken(token, tenantKey, revision, controller.signal);
  } catch {
    if (revision !== authRevision || controller.signal.aborted) return;
    authError.value = "无法获取租户信息，请重试";
    authErrorKind.value = "general";
    authState.value = "error";
  }
}

function reloadCurrentPage() {
  window.location.reload();
}

function closeFeishuLogin() {
  cancelAuthorization();
  authUrl.value = "";
  authState.value = "login";
}

function handleAuthorizationMessage(event: MessageEvent) {
  const attempt = authAttempt;
  if (!attempt || authState.value !== "authorizing" || attempt.revision !== authRevision) return;
  const message = readSidebarAuthCallbackMessage(event, authFrameRef.value?.contentWindow ?? null, attempt.uuid);
  if (!message) return;
  if (message.phase === "status") {
    if (message.outcome === "failure") {
      attempt.outcome = "failure";
      attempt.controller.abort();
      if (attempt.token) {
        clearSidebarToken(window.localStorage, attempt.tenantKey);
        attempt.token = null;
      }
    } else if (message.outcome === "success") {
      attempt.outcome = "success";
    }
    return;
  }
  if (message.outcome !== "success" || attempt.outcome === "failure") {
    closeFeishuLogin();
    if (message.outcome === "failure") authError.value = "授权失败，请重新登录";
    return;
  }
  attempt.outcome = "success";
  attempt.returned = true;
  authUrl.value = "";
  authState.value = "checking";
  if (attempt.token) void verifySidebarToken(attempt.token, attempt.tenantKey, attempt.revision, attempt.controller.signal);
}

watch(trialRenewalMessage, async (message) => {
  if (!message) return;
  const active = document.activeElement;
  trialRenewalReturnFocus = active instanceof HTMLElement
    && !active.closest(".authorization-overlay, .authorization-frame-overlay") ? active : null;
  await nextTick();
  trialRenewalCloseRef.value?.focus();
});

watch(authState, async (state) => {
  await nextTick();
  if (state === "login") authLoginButtonRef.value?.focus();
  if (state === "error") {
    if (authErrorKind.value === "permissions") authPermissionContactRef.value?.focus();
    else authRetryButtonRef.value?.focus();
  }
  if (state === "authorizing") authCloseButtonRef.value?.focus();
  if (state === "entitlement") authEntitlementContactRef.value?.focus();
});

function feishuLogin() {
  if (authState.value === "authorizing") return;
  const tenantKey = authTenantKey;
  if (!tenantKey) {
    authError.value = "无法获取租户信息，请重试";
    authState.value = "error";
    return;
  }
  cancelAuthorization();
  const uuid = generateUuid();
  const controller = new AbortController();
  authController = controller;
  const revision = authRevision;
  const attempt: AuthAttempt = { uuid, tenantKey, revision, controller, outcome: "pending", returned: false, token: null };
  authAttempt = attempt;
  authError.value = "";
  authUrl.value = buildSidebarAuthorizationUrl(uuid);
  authState.value = "authorizing";
  void (async () => {
    try {
      const token = await pollSidebarToken(uuid, controller.signal);
      if (revision !== authRevision || controller.signal.aborted) return;
      saveSidebarToken(window.localStorage, attempt.tenantKey, token);
      attempt.token = token;
      if (attempt.returned && attempt.outcome === "success") {
        await verifySidebarToken(token, attempt.tenantKey, revision, controller.signal);
      }
    } catch (cause) {
      if (revision !== authRevision || controller.signal.aborted) return;
      authUrl.value = "";
      authError.value = cause instanceof SidebarAuthorizationError ? cause.message : "获取登录结果失败，请重新登录";
      authState.value = "login";
    }
  })();
}
async function resolveDecision(decision: "save" | "discard" | "cancel") {
  const action = decisionDialog.value;
  decisionDialog.value = null;
  if (!action || decision === "cancel") {
    if (decision === "cancel") {
      if (action === "context") {
        showCopy(contextDecisionCancelStatusCode(pendingLoadRequest.value));
      }
      pendingContext.value = null;
      pendingLoadRequest.value = null;
      pendingPreviewTemplateId.value = null;
    }
    return;
  }
  if (action === "context") {
    const request = pendingLoadRequest.value;
    if (decision === "save") {
      const saved = await saveTemplate({ allowContextChange: true });
      if (!saved) return;
      if ((request === "batch" || request === "records") && workspaceMode.value === "edit"
        && !await applyPreviewMode()) return;
    } else if (request === "batch" || request === "exit" || request === "records") {
      const loaded = isBatchMode.value && workspaceMode.value === "edit"
        ? await restoreBatchEditBaseline()
        : await loadTemplateAndPreview(printJob.value, selection.value, contextRevision,
          draftOriginId.value ?? (selectedTemplateId.value === "automatic" ? null : selectedTemplateId.value));
      if (!loaded) return;
      if (request === "batch" && !renderedPages.value) return;
      workspaceMode.value = modeAfterDiscardForLoadRequest(request, workspaceMode.value);
    }
    pendingContext.value = null;
    pendingLoadRequest.value = null;
    if (request === "exit") void exitBatchMode();
    else if (request === "records") void chooseRecords();
    else {
      if (request !== "batch") invalidateContext();
      void loadRecords(request === "batch");
    }
    return;
  }
  const requestedTemplateId = pendingPreviewTemplateId.value;
  pendingPreviewTemplateId.value = null;
  if (decision === "save") {
    const saved = await saveTemplate();
    if (!saved) return;
  } else {
    const loaded = isBatchMode.value && workspaceMode.value === "edit"
      ? await restoreBatchEditBaseline()
      : await loadTemplateAndPreview(printJob.value, selection.value, contextRevision,
        draftOriginId.value ?? (selectedTemplateId.value === "automatic" ? null : selectedTemplateId.value));
    if (!loaded) return;
  }
  if (action === "leave" && requestedTemplateId) {
    workspaceMode.value = "preview";
    await selectTemplate(requestedTemplateId);
  } else if (action === "leave" && workspaceMode.value === "edit") await applyPreviewMode();
  else if (action === "reload" && decision === "save") {
    await loadTemplateAndPreview(printJob.value, selection.value, contextRevision, selectedTemplateId.value);
  }
}

function selectEditorPanel(panel: EditorPanel) {
  activeEditorPanel.value = panel;
}

async function writeClipboardText(text: string) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to the browser's synchronous clipboard path for iframe hosts.
    }
  }
  if (typeof document === "undefined" || !document.body) {
    throw new Error("当前环境不支持复制数据源");
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("浏览器拒绝复制数据源");
}

async function copyDataSource(source: { id: string; label: string }) {
  const payload = buildDataSourceClipboardPayload(source);
  error.value = "";
  try {
    await writeClipboardText(payload.text);
    copiedSourceId.value = source.id;
    window.setTimeout(() => { if (copiedSourceId.value === source.id) copiedSourceId.value = ""; }, 1800);
    if (designerRef.value) rememberCopiedDataSource(designerRef.value, payload);
    showCopy(source.id.includes(".__duowei_column_")
      ? "status.source.copiedCell"
      : "status.source.copiedText", { name: source.label });
  } catch (cause) {
    error.value = sanitizeForUser(cause);
    showCopy("error.source.copy");
  }
}

function startComponentDrag(type: DesignerComponentType, event: DragEvent) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData("application/json", JSON.stringify({ type }));
}

async function printOutput() {
  if (!designerRef.value || !printJob.value || !selection.value) return;
  const active = selection.value;
  const revision = contextRevision;
  busy.value = true;
  error.value = "";
  try {
    if (workspaceMode.value !== "preview") throw new Error("请先返回预览，确认最新页面后再打印");
    await assertCurrentContext(active, revision);
    const rendered = renderedPages.value;
    if (!isRenderedPrintJobCurrent(rendered, printJob.value, rendered?.layout ?? "default")) {
      throw new Error("打印预览尚未准备好，请先刷新预览");
    }
    await printRenderedPages(rendered!);
    await assertCurrentContext(active, revision);
    showCopy("status.output.printStarted");
  } catch (cause) {
    if (revision === contextRevision) {
      error.value = sanitizeForUser(cause);
      showCopy("warn.output.printIncomplete");
    }
  } finally {
    busy.value = false;
  }
}

async function exportPdf() {
  if (!designerRef.value || !printJob.value || !selection.value) return;
  const active = selection.value;
  const revision = contextRevision;
  busy.value = true;
  error.value = "";
  try {
    if (workspaceMode.value !== "preview" || !isRenderedPrintJobCurrent(
      renderedPages.value, printJob.value, renderedPages.value?.layout ?? "default")) {
      throw new Error("请先返回预览，确认最新页面后再导出 PDF");
    }
    await assertCurrentContext(active, revision);
    const result = await exportPrintJob(designerRef.value, printJob.value, "duowei-print.pdf");
    await assertCurrentContext(active, revision);
    const size = result.bytes >= 1024
      ? `${(result.bytes / 1024).toFixed(1)} KB`
      : `${result.bytes} B`;
    // 纸张 pt 与小数尺寸属于工程信息，对办公人员无意义，气泡只报页数与体积
    showCopy("status.output.pdfReady", { pages: result.pages, size });
  } catch (cause) {
    if (revision === contextRevision) {
      error.value = sanitizeForUser(cause);
      showCopy("warn.output.pdfIncomplete");
    }
  } finally {
    busy.value = false;
  }
}

const readOnlyToast = feedbackText("status.permission.readonly");
let firstLoadDone = false;
let readOnlyToastPending = false;

/** 提示要等首屏加载的空档过去再写，否则会被加载过程中的状态文案覆盖 */
function flushReadOnlyToast() {
  if (!readOnlyToastPending || !firstLoadDone) return;
  readOnlyToastPending = false;
  // 权限说明不是故障：信息态上屏，并单独计时收起，不占用 error 通道
  readOnlyNotice.value = readOnlyToast;
  showStatus(readOnlyToast, "info");
  if (readOnlyNoticeTimer) clearTimeout(readOnlyNoticeTimer);
  readOnlyNoticeTimer = setTimeout(() => {
    readOnlyNotice.value = "";
  }, durationFor("info", readOnlyToast));
}

/**
 * 引擎 stitchImages 把 `img.onerror` 的事件对象直接当作 Promise 拒绝原因抛出，这类 reason 是
 * DOM Event、没有 stack：dev 下会被 webpack-dev-server 当成未知异常弹全屏浮层，生产下则是一条
 * 无人处理的 unhandledrejection（导出静默失败）。这里在捕获阶段兜住「资源加载失败」这一类，
 * 阻止浮层与浏览器默认报错并翻译成可读提示；普通 Error 异常不拦截，仍按原样暴露。
 */
const STITCHED_IMAGE_ERROR_PREFIX = "[duowei] print page image failed to load";
function rejectedResourceSource(reason: unknown): string | null {
  if (reason instanceof Event && reason.type === "error") {
    const target = reason.target;
    return target instanceof HTMLImageElement ? target.currentSrc || target.src : "";
  }
  if (reason instanceof Error && reason.message.startsWith(STITCHED_IMAGE_ERROR_PREFIX)) {
    return reason.message.slice(STITCHED_IMAGE_ERROR_PREFIX.length).replace(/^:\s*/, "");
  }
  return null;
}

function handleUnhandledResourceRejection(event: PromiseRejectionEvent) {
  const source = rejectedResourceSource(event.reason);
  if (source === null) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  console.warn("[多维打印] 图片资源加载失败，对应位置留空：", source || "unknown");
  // 「按空白输出」是实现视角的说法，办公人员只需要知道图片没出来、版式不受影响
  showStatus("图片加载失败，对应位置留空", "warning");
}

/** 探测编辑权限；只读时由 writeActionsDisabled 与 batch-workspace-action-state 统一置灰，并提示一次 */
async function refreshEditPermission() {
  const editable = await canEditCurrentBase();
  canEditBase.value = editable;
  readOnlyToastPending = !editable;
  flushReadOnlyToast();
}

onMounted(() => {
  pageUuid.value = generateUuid();
  void checkStoredSidebarToken();
  window.addEventListener("message", handleAuthorizationMessage);
  window.addEventListener("duowei-print:designer-load-error", handleDesignerLoadError);
  window.addEventListener("unhandledrejection", handleUnhandledResourceRejection, true);
  document.addEventListener("pointerdown", handleGlobalPointerDown);
  document.addEventListener("keydown", handleGlobalKeydown);
    document.addEventListener("click", handleDocumentCapture, true);
  stopDesignerPrintInterception = installDesignerPrintInterception(window, () => {
    void printOutput();
  });
  stopDesignerSaveInterception = installDesignerSaveInterception(window, () => {
    if (workspaceMode.value === "edit") void saveTemplate();
  });
  if (designerRef.value?.isReady) markDesignerReady();
  stopSelectionWatch = bitable.base.onSelectionChange(({ data }) => {
    if (!selection.value || sameContext(selection.value, data)) return;
    if (shouldIgnorePendingSelectionChange({
      hasPendingExplicitLoad: decisionDialog.value === "context" && pendingLoadRequest.value !== null,
      current: selection.value,
      incoming: data,
    })) return;
    if (shouldGuardUnsavedNavigation(refreshTemplateDirtyState())) {
      pendingContext.value = data.baseId && data.tableId && data.viewId
        ? {
            baseId: data.baseId,
            tableId: data.tableId,
            viewId: data.viewId,
            recordId: data.recordId ?? null,
          }
        : null;
      pendingLoadRequest.value = null;
      decisionDialog.value = "context";
      showCopy("warn.template.recordSwitchedDirty");
      return;
    }
    invalidateContext();
    void loadRecords(false);
  });
  void refreshEditPermission();
  stopPermissionWatch = bitable.base.onPermissionChange(() => {
    void refreshEditPermission();
  });
  void loadRecords(false).finally(() => {
    firstLoadDone = true;
    flushReadOnlyToast();
  });
});

onBeforeUnmount(() => {
  cancelAuthorization();
  window.removeEventListener("message", handleAuthorizationMessage);
  window.removeEventListener("duowei-print:designer-load-error", handleDesignerLoadError);
  window.removeEventListener("unhandledrejection", handleUnhandledResourceRejection, true);
  document.removeEventListener("pointerdown", handleGlobalPointerDown);
  document.removeEventListener("keydown", handleGlobalKeydown);
  document.removeEventListener("click", handleDocumentCapture, true);
  if (statusToastTimer) clearTimeout(statusToastTimer);
  if (readOnlyNoticeTimer) clearTimeout(readOnlyNoticeTimer);
  if (batchProjectionSyncTimer) clearTimeout(batchProjectionSyncTimer);
  stopSelectionWatch?.();
  stopPermissionWatch?.();
  stopDataSourceTerminology?.();
  stopDataSourceEditingLifecycle?.();
  stopDesignerDirtyTracking?.();
  stopDesignerPrintInterception?.();
  stopDesignerSaveInterception?.();
  stopDesignerWorkspaceChrome?.();
  stopDesignerTemplatePanelSuppression?.();
});
</script>

<template>
  <main class="app-shell" :class="`surface-${workspaceSurface}`">
    <header class="app-header" :inert="authState !== 'verified' || !!trialRenewalMessage">
      <div class="brand-block" aria-label="多维打印">
        <span class="brand-mark" aria-hidden="true">印</span>
        <h1>多维打印</h1>
      </div>
      <nav class="header-links" aria-label="帮助">
        <a ref="headerHelpRef" class="button button-secondary header-link" href="https://ldkj.feishu.cn/docx/GEvudGpzioPbxtxfUxccm1spn7d"
          target="_blank" rel="noopener noreferrer">操作手册</a>
        <a class="button button-secondary header-link" :href="customerServiceUrl"
          target="_blank" rel="noopener noreferrer">联系客服</a>
      </nav>
    </header>

    <div v-if="showStatusFeedback" class="status-line" :class="`status-line-${statusLineTone}`" :inert="authState !== 'verified' || !!trialRenewalMessage"
      :role="statusLineError ? 'alert' : 'status'" aria-live="polite">
      <svg class="status-indicator" viewBox="0 0 20 20" aria-hidden="true">
        <template v-if="statusLineTone === 'error' || statusLineTone === 'warning'">
          <circle cx="10" cy="10" r="9" fill="currentColor" />
          <path d="M10 5.5v5M10 14v.1" stroke="white" stroke-width="1.8" stroke-linecap="round" />
        </template>
        <circle v-else-if="statusLineTone === 'progress'" cx="10" cy="10" r="7.5" fill="none"
          stroke="currentColor" stroke-width="2" stroke-dasharray="34 14" />
        <template v-else-if="statusLineTone === 'info'">
          <circle cx="10" cy="10" r="9" fill="currentColor" />
          <path d="M10 9.2v4.9" stroke="white" stroke-width="1.8" stroke-linecap="round" />
          <circle cx="10" cy="6.3" r="1.1" fill="white" />
        </template>
        <template v-else>
          <circle cx="10" cy="10" r="9" fill="currentColor" />
          <path d="m6 10 2.5 2.5L14 7" fill="none" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </template>
      </svg>
      <span v-if="statusFeedback.primary" class="status-primary">{{ statusFeedback.primary }}</span>
      <span v-if="statusFeedback.detail" class="status-detail">{{ statusFeedback.detail }}</span>
      <button v-if="showBatchRetry" class="status-retry-button" type="button"
        @click="retryBatchCandidate">重试批量读取</button>
    </div>

    <section class="workspace" :class="`workspace-${workspaceMode}`" :inert="authState !== 'verified' || !!trialRenewalMessage">
      <aside class="sidebar" :aria-label="presentation.showTemplateDirectory ? '模板目录' : '编辑操作区'">
        <section v-if="presentation.showTemplateDirectory" class="sidebar-section template-section">
          <div class="sidebar-title-row">
            <span class="sidebar-title">模板</span>
            <span class="sidebar-count">{{ visibleTemplateCount }} 个</span>
          </div>
          <div class="template-list">
            <template v-for="entry in templateListEntries" :key="entry.type === 'saved' ? entry.item.id : 'automatic'">
              <div v-if="entry.type === 'saved'" class="template-directory-row"
                :class="{ 'template-directory-row-active': selectedTemplateId === entry.item.id }">
                <button class="template-item" :class="{ 'template-item-active': selectedTemplateId === entry.item.id }"
                  :disabled="busy" @click="requestTemplateSelection(entry.item.id)">
                  <span class="template-item-copy">
                    <strong>{{ entry.item.name }}</strong>
                    <small>
                      <span class="template-layout-label">{{ templateLayoutLabel(entry.item.template) }}</span>
                      <span v-if="entry.item.id === templateCollection.defaultId" class="default-tag">默认</span>
                    </small>
                  </span>
                </button>
                <div class="menu-anchor template-more-anchor">
                  <button class="template-more-button" type="button" aria-haspopup="menu"
                    :aria-expanded="activeTemplateMenuId === entry.item.id" :aria-label="`${entry.item.name}的更多操作`"
                    :disabled="writeActionsDisabled" :title="writeActionsHint"
                    @click.stop="toggleTemplateMenu(entry.item.id)">···</button>
                  <div v-if="activeTemplateMenuId === entry.item.id" class="action-menu template-action-menu" role="menu">
                    <button class="action-menu-item" role="menuitem" :disabled="writeActionsDisabled"
                      :title="writeActionsHint" @click="requestDirectoryAction('rename', entry.item)">重命名</button>
                    <button v-if="entry.item.id !== templateCollection.defaultId" class="action-menu-item" role="menuitem"
                      :disabled="writeActionsDisabled" :title="writeActionsHint"
                      @click="requestDirectoryAction('default', entry.item)">设为默认模板</button>
                    <button class="action-menu-item action-menu-danger" role="menuitem"
                      :disabled="writeActionsDisabled || (entry.item.id === templateCollection.defaultId && templateCollection.templates.length > 1)"
                      :title="writeActionsHint" @click="requestDirectoryAction('remove', entry.item)">删除模板</button>
                  </div>
                </div>
              </div>
              <button v-else
                class="template-item"
                :class="{ 'template-item-active': selectedTemplateId === 'automatic' }"
                :disabled="!templateLoaded"
                @click="requestTemplateSelection('automatic')"
              >
                <span class="template-item-copy">
                  <strong>自动模板</strong>
                  <small>{{ templateFallback ? feedbackText("label.template.fallback") : '未保存' }}</small>
                </span>
              </button>
            </template>
          </div>
          <div class="template-create menu-anchor">
            <button class="button button-secondary button-new-template" type="button" aria-haspopup="menu"
              :aria-expanded="newTemplateMenuOpen" :disabled="writeActionsDisabled || !templateLoaded || !templateSaveAllowed"
              :title="writeActionsHint"
              @click="toggleNewTemplateMenu">
              <span aria-hidden="true">＋</span> 新建模板
            </button>
            <div v-if="newTemplateMenuOpen" class="action-menu template-create-menu" role="menu">
              <button v-for="option in TEMPLATE_CREATION_OPTIONS" :key="option.kind"
                class="action-menu-item" role="menuitem" :disabled="writeActionsDisabled"
                :title="writeActionsHint" @click="createTemplate(option.kind)">
                <span><strong>{{ option.label }}</strong><small>{{ option.description }}</small></span>
              </button>
            </div>
            <div v-if="templateCreateError" class="template-create-error" role="alert">
              <span>{{ templateCreateError }}</span>
              <button type="button" :disabled="writeActionsDisabled" :title="writeActionsHint"
                @click="createTemplate(lastTemplateCreateKind)">重试创建</button>
            </div>
          </div>
        </section>

        <template v-if="presentation.showEditorPanel">
          <nav class="editor-tabs" aria-label="编辑工具">
            <button v-for="panel in EDITOR_PANELS" :key="panel" class="editor-tab"
              :class="{ 'editor-tab-active': activeEditorPanel === panel }"
              :aria-selected="activeEditorPanel === panel" @click="selectEditorPanel(panel)">
              {{ editorPanelLabels[panel] }}
            </button>
          </nav>

          <div v-if="activeEditorPanel === 'data-sources'" class="sidebar-section editor-content source-panel">
            <label class="source-search"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg><input v-model="dataSourceSearch" placeholder="搜索字段" aria-label="搜索数据源字段" /></label>
            <strong class="editor-group-title source-section-heading">当前记录 <span>{{ fieldDataSources.length }} 个字段</span></strong>
            <template v-for="field in fieldDataSources.filter(item => !dataSourceSearch.trim() || item.name.includes(dataSourceSearch.trim()) || (item.detailColumns ?? item.arrayColumns ?? []).some(column => column.header.includes(dataSourceSearch.trim())))" :key="field.id">
            <details v-if="isDetailLinkField(field)" class="detail-source-group" :open="dataSourceSearch.trim() ? true : undefined">
              <summary class="data-source-row detail-source-summary">
                <span class="source-main"><svg class="source-type-icon source-link-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="10" height="7" rx="3"/><rect x="8" y="10" width="10" height="7" rx="3"/><path d="m8 8 4 4"/></svg><span>{{ field.name }}</span></span>
                <small class="detail-source-count">{{ (field.detailColumns ?? field.arrayColumns ?? []).length }} 字段</small><svg class="source-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>
              </summary>
              <div class="detail-source-fields">
              <button v-for="column in (field.detailColumns ?? field.arrayColumns ?? []).filter(item => !dataSourceSearch.trim() || field.name.includes(dataSourceSearch.trim()) || item.header.includes(dataSourceSearch.trim()))" :key="column.field"
                class="data-source-row detail-source-child" type="button" :disabled="busy"
                :aria-label="`复制明细字段 ${field.name}.${column.header}`"
                @click="copyDataSource({ id: detailFieldDataSourceId(field.id, column.field), label: `${field.name}.${column.header}` })">
                <span class="detail-field-copy"><span class="source-main"><span class="source-type-letter" aria-hidden="true">A</span><span :title="column.header">{{ column.header }}</span></span><span class="source-placeholder">[{{ column.header }}]</span></span>
                <svg class="source-copy-icon" viewBox="0 0 20 20" aria-hidden="true"><path v-if="copiedSourceId === detailFieldDataSourceId(field.id, column.field)" d="m4 10 4 4 8-9"/><g v-else><rect x="7" y="3" width="10" height="12" rx="2"/><path d="M13 17H5a2 2 0 0 1-2-2V7"/></g></svg>
              </button>
              <span v-if="!(field.detailColumns ?? field.arrayColumns ?? []).length" class="empty-copy">关联表没有可用字段</span>
              </div>
            </details>
            <button v-else class="data-source-row" type="button" :disabled="busy"
              :aria-label="`复制数据源 ${field.name}`"
              @click="copyDataSource({ id: fieldDataSourceId(field.id), label: field.name })">
              <span class="source-main"><span class="source-type-letter" aria-hidden="true">{{ /number|currency|percent|^2$|^9902$/i.test(field.type) ? "#" : /date|time|^5$|^1001$|^1002$/i.test(field.type) ? "▦" : "A" }}</span><span :title="field.name">{{ field.name }}</span></span>
              <svg class="source-copy-icon" viewBox="0 0 20 20" aria-hidden="true"><path v-if="copiedSourceId === fieldDataSourceId(field.id)" d="m4 10 4 4 8-9"/><g v-else><rect x="7" y="3" width="10" height="12" rx="2"/><path d="M13 17H5a2 2 0 0 1-2-2V7"/></g></svg>
            </button>
            </template>
            <span v-if="!fieldDataSources.length" class="empty-copy">当前表没有可用字段</span>
            <strong class="editor-group-title editor-group-system">系统</strong>
            <button class="data-source-row" type="button" aria-label="复制数据源 打印日期"
              @click="copyDataSource({ id: SYSTEM_PRINT_DATE_ID, label: '打印日期' })">
              <span class="source-main"><span class="source-type-letter" aria-hidden="true">◷</span><span>打印日期</span></span>
              <svg class="source-copy-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="3" width="10" height="12" rx="2"/><path d="M13 17H5a2 2 0 0 1-2-2V7"/></svg>
            </button>
            <span v-if="dataSourceSearch.trim() && !fieldDataSources.some(item => item.name.includes(dataSourceSearch.trim()) || (item.detailColumns ?? item.arrayColumns ?? []).some(column => column.header.includes(dataSourceSearch.trim())))" class="empty-copy">没有匹配的字段</span>
            <p class="source-panel-hint">点击字段复制，粘贴到编辑区域</p>
          </div>
          <div v-if="activeEditorPanel === 'components'" class="sidebar-section editor-content">
            <p class="component-hint">拖动组件到画布；选中组件后在右侧属性面板设置。</p>
            <section v-for="group in DESIGNER_COMPONENT_GROUPS" :key="group.id" class="component-group">
              <strong class="editor-group-title">{{ group.label }}</strong>
              <button v-for="component in group.items" :key="component.type"
                class="data-source-row component-row" type="button" draggable="true"
                :aria-label="`拖动${component.label}组件到画布`"
                @dragstart="startComponentDrag(component.type, $event)">
                <span class="source-main">
                  <span class="source-symbol component-symbol" aria-hidden="true">{{ component.symbol }}</span>
                  <span class="component-copy"><span>{{ component.label }}</span><small>{{ component.description }}</small></span>
                </span>
                <small>拖入</small>
              </button>
            </section>
          </div>
        </template>
      </aside>

      <section class="workspace-main">
        <header v-if="presentation.showWorkspaceToolbar" class="workspace-toolbar">
          <div class="workspace-heading">
            <div class="workspace-title-line">
              <h2>{{ currentTemplateName }}</h2>
              <span v-if="workspaceMode === 'edit'" class="status-chip" :class="`status-${templateStatus}`">
                {{ templateStatusLabel }}
              </span>
            </div>
            <span v-if="workspaceMode === 'edit' && isBatchMode">
              {{ printJob?.table.name || "正在读取数据表" }} / 已选 {{ printJob?.documents.length ?? 0 }} 条 · 全部记录可滚动编辑 · 修改同步到全部记录
            </span>
            <span v-else>{{ printJob?.table.name || "正在读取数据表" }} / {{ currentRecordLabel }} ·
              {{ workspaceMode === 'edit'
                ? '模板编辑'
                : `${renderedLayoutLabel} · ${renderedOutputPageCount(renderedPages)} 页` }}</span>
          </div>
          <div class="workspace-actions">
            <button v-if="!isBatchMode || presentation.showRecordPicker"
              class="button button-secondary button-pick-record"
              :disabled="batchWorkspaceActions.recordPickerDisabled"
              :title="batchWorkspaceActions.outputBlockReason || undefined" @click="chooseRecords">
              {{ recordPickerLabel }}
            </button>
            <div v-if="isBatchMode" class="batch-layout-switch" role="group" aria-label="批量排版">
              <!-- <span>批量排版</span> -->
              <button v-for="option in BATCH_LAYOUT_OPTIONS" :key="option.kind" type="button"
                class="batch-layout-button" :class="{ 'batch-layout-button-active': option.kind === currentBatchLayout }"
                :disabled="writeActionsDisabled || option.kind === currentBatchLayout || !storedTemplate || selectedTemplateId === 'automatic'"
                :title="writeActionsHint || option.description" @click="changeBatchLayout(option.kind)">
                {{ option.label.replace('排版', '') }}
              </button>
            </div>
            <button v-if="presentation.showBack" class="button button-tertiary back-button"
              :disabled="busy" @click="requestPreviewMode">
              <span aria-hidden="true">←</span> 返回{{ isBatchMode ? "批量预览" : "预览" }}
            </button>
            <button v-if="presentation.showExitBatch" class="button button-tertiary" :disabled="writeActionsDisabled"
              :title="writeActionsHint" @click="requestExitBatch">退出批量</button>
            <button v-if="presentation.showOutputs" class="button button-secondary"
              :disabled="batchWorkspaceActions.outputDisabled"
              :title="batchWorkspaceActions.outputBlockReason || undefined" @click="exportPdf">
              {{ batchWorkspaceActions.exportPdfLabel }}
            </button>
            <button v-if="presentation.showOutputs" class="button button-primary"
              :disabled="batchWorkspaceActions.outputDisabled"
              :title="batchWorkspaceActions.outputBlockReason || undefined" @click="printOutput">
              {{ batchWorkspaceActions.printLabel }}
            </button>
            <button v-if="presentation.showEditTemplate" class="button button-secondary"
              :disabled="writeActionsDisabled || !templateSelected || !templateSaveAllowed || (isBatchMode && !renderedPages)"
              :title="writeActionsHint" @click="enterEditMode">编辑模板</button>
            <button v-if="presentation.showSave" class="button button-primary"
              :disabled="writeActionsDisabled || !templateSaveAllowed" :title="writeActionsHint"
              :aria-busy="savingTemplate" @click="saveTemplate()"><span v-if="savingTemplate" class="save-button-spinner"
                aria-hidden="true"></span>{{ savingTemplate ? '保存中…' : '保存模板' }}</button>
          </div>
        </header>

        <div class="canvas-stage">
          <div class="designer-host" :class="{ 'designer-host-preview': !presentation.showDesigner }"
            :aria-hidden="!presentation.showDesigner ? 'true' : 'false'"
            :inert="!presentation.showDesigner ? true : undefined">
            <print-designer ref="designerRef" lang="zh" @ready="markDesignerReady" />
          </div>
          <div v-if="canvasRebinding" class="canvas-rebind-mask" aria-hidden="true">
            <span class="canvas-rebind-hint">{{ feedbackText("label.sync.canvas") }}</span>
          </div>
          <section v-if="presentation.showPreview" ref="previewSurfaceRef" class="preview-surface" aria-label="打印预览">
            <div v-if="batchPreviewStale && !batchSavePreviewPending" class="preview-stale-action">
              <button class="button button-outline" type="button" :disabled="busy" @click="refreshStaleBatchPreview">批量预览未刷新，点击重试</button>
            </div>
            <div v-if="previewHtml && !batchSavePreviewPending" class="preview-paper-wrap">
              <div class="preview-paper-size" :style="previewPaperStyle">
                <iframe :srcdoc="previewHtml" :style="previewFrameStyle" title="打印预览"
                  class="preview-frame" scrolling="no" />
              </div>
            </div>
            <div v-else class="preview-empty">
              <strong>{{ batchSavePreviewPending ? '正在生成批量预览' : !hasSelectedRecord ? '请选择记录' : emptyPreviewCopy.title }}</strong>
              <span v-if="!hasSelectedRecord">请先点击「选择记录」勾选需要打印的记录</span>
              <span v-else-if="!batchSavePreviewPending && previewError">{{ previewError }}</span>
              <span v-else-if="!batchSavePreviewPending && emptyPreviewCopy.hint">{{ emptyPreviewCopy.hint }}</span>
              <button v-if="!batchSavePreviewPending && previewError && hasSelectedRecord" class="button button-outline" :disabled="busy" @click="previewOutput">重试预览</button>
            </div>
          </section>
        </div>
      </section>
    </section>

    <section v-if="authState === 'checking'" class="authorization-overlay" role="status" aria-live="polite">
      <div class="decision-card"><p>正在验证登录状态…</p></div>
    </section>

    <section v-if="authState === 'login' || authState === 'error'" class="authorization-overlay"
      role="dialog" aria-modal="true" aria-labelledby="authorization-title" aria-describedby="authorization-description">
      <div class="decision-card">
        <h2 id="authorization-title">温馨提示</h2>
        <p id="authorization-description">{{ authState === 'error'
          ? authErrorKind === 'permissions' ? '权限校验失败，请稍后重试' : '授权验证失败，请重试' : authReason === 'expired'
          ? '用户的登录失效，重新请授权登录，才能正常使用功能' : '打印宝应用须由应用管理员安装。若尚未安装，请联系应用管理员完成安装，随后重新打开打印宝并授权登录；若已安装，可直接授权登录。' }}</p>
        <p v-if="authError && authErrorKind !== 'permissions'" class="authorization-error" role="alert">{{ authError }}</p>
        <div class="decision-actions">
          <a v-if="authState === 'login'" ref="authInstallLinkRef" class="button button-outline" href="https://app.feishu.cn/app/cli_9feb186350fe900e"
            target="_blank" rel="noopener noreferrer">安装应用</a>
          <a v-if="authState === 'error' && authErrorKind === 'permissions'" ref="authPermissionContactRef"
            class="button button-outline" :href="customerServiceUrl" target="_blank" rel="noopener noreferrer">联系客服</a>
          <button v-if="authState === 'error' && authErrorKind === 'permissions'" ref="authRetryButtonRef" type="button" class="button button-primary"
            @click="reloadCurrentPage">重新加载</button>
          <button v-else-if="authState === 'error'" ref="authRetryButtonRef" type="button" class="button button-primary"
            @click="checkStoredSidebarToken">重试</button>
          <button v-else-if="authState === 'login'" ref="authLoginButtonRef" type="button" class="button button-primary" @click="feishuLogin">登录</button>
        </div>
      </div>
    </section>

    <section v-if="authState === 'entitlement'" class="authorization-overlay"
      role="dialog" aria-modal="true" aria-labelledby="entitlement-title" aria-describedby="entitlement-description">
      <div class="decision-card">
        <h2 id="entitlement-title">温馨提示</h2>
        <p id="entitlement-description">{{ authEntitlement === 'install'
          ? '请先安装打印宝应用并购买多维表格边栏插件套餐，才能正常使用功能' : '您当前使用的多维表格边栏插件套餐已过期或多维表格边栏插件套餐未购买' }}</p>
        <div class="decision-actions">
          <a ref="authEntitlementContactRef" class="button button-outline" :href="customerServiceUrl"
            target="_blank" rel="noopener noreferrer">联系客服</a>
          <a ref="authEntitlementActionRef" class="button button-primary" :href="appManageUrl"
            target="_blank" rel="noopener noreferrer">{{ authEntitlement === 'install' ? '安装应用' : '立即续费' }}</a>
        </div>
      </div>
    </section>

    <section v-if="authState === 'verified' && trialRenewalMessage" class="authorization-overlay trial-renewal-overlay"
      role="dialog" aria-modal="true" aria-labelledby="trial-renewal-title" aria-describedby="trial-renewal-description">
      <div class="decision-card">
        <div class="trial-renewal-header">
          <h2 id="trial-renewal-title">温馨提示</h2>
          <button ref="trialRenewalCloseRef" type="button" class="button trial-renewal-close"
            aria-label="关闭温馨提示" @click="closeTrialRenewalNotice">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M5 5l10 10M15 5L5 15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <p id="trial-renewal-description" class="trial-renewal-description">{{ trialRenewalMessage }}</p>
        <div class="decision-actions">
          <a ref="trialRenewalContactRef" class="button button-outline" :href="customerServiceUrl"
            target="_blank" rel="noopener noreferrer">联系客服</a>
          <a ref="trialRenewalActionRef" class="button button-primary" :href="appManageUrl"
            target="_blank" rel="noopener noreferrer">立即续费</a>
        </div>
      </div>
    </section>

    <section v-if="authState === 'authorizing'" class="authorization-frame-overlay" role="dialog"
      aria-modal="true" aria-label="飞书授权登录">
      <div class="authorization-frame-toolbar">
        <span>正在等待飞书授权…</span>
        <button ref="authCloseButtonRef" type="button" class="button button-outline" @click="closeFeishuLogin">关闭</button>
      </div>
      <iframe ref="authFrameRef" class="authorization-frame" :src="authUrl" title="飞书授权登录" id="authUrl"/>
    </section>

    <section
      v-if="templateManagementDialog && authState === 'verified'"
      class="decision-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="template-management-title"
      aria-describedby="template-management-description"
      @click.self="closeTemplateManagementDialog"
    >
      <div ref="templateManagementCardRef" class="decision-card template-management-card"
        @keydown.tab="trapTemplateManagementFocus">
        <h2 id="template-management-title">{{ templateManagementCopy.title }}</h2>
        <template v-if="templateManagementDialog.action === 'rename'">
          <p id="template-management-description">{{ templateManagementCopy.body }}</p>
          <label class="template-name-field">
            <span>模板名称</span>
            <input ref="templateRenameInputRef" v-model="templateRenameInput" class="template-name-input"
              aria-label="模板名称" maxlength="50" @keydown.enter.prevent="confirmTemplateManagement" />
          </label>
        </template>
        <p v-else id="template-management-description">{{ templateManagementCopy.body }}</p>
        <div class="decision-actions">
          <button ref="templateManagementCancelRef" type="button" class="button button-quiet" :disabled="busy"
            @click="closeTemplateManagementDialog">取消</button>
          <button v-if="templateManagementDialog.action === 'rename'" type="button" class="button button-primary"
            :disabled="templateManagementConfirmDisabled || !canEditBase" :title="writeActionsHint"
            @click="confirmTemplateManagement">保存名称</button>
          <button v-else type="button" class="button button-danger"
            :disabled="templateManagementConfirmDisabled || !canEditBase" :title="writeActionsHint"
            @click="confirmTemplateManagement">确认删除</button>
        </div>
      </div>
    </section>

    <section
      v-if="decisionDialog && authState === 'verified'"
      class="decision-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="unsaved-title"
    >
      <div class="decision-card">
        <h2 id="unsaved-title">{{ decisionCopy.title }}</h2>
        <p>{{ decisionCopy.body }}</p>
        <div class="decision-actions">
          <button class="button button-quiet" :disabled="busy" @click="resolveDecision('cancel')">继续编辑</button>
          <button class="button button-outline" :disabled="busy" @click="resolveDecision('discard')">放弃修改</button>
          <button
            class="button button-primary"
            :disabled="writeActionsDisabled || !templateSaveAllowed"
            :title="writeActionsHint"
            @click="resolveDecision('save')"
          >
            保存并继续
          </button>
        </div>
      </div>
    </section>
  </main>
</template>

<style scoped>
.app-shell {
  --ui-primary: #3370ff;
  --ui-primary-hover: #245bdb;
  --ui-primary-pressed: #1c4cba;
  --ui-primary-subtle: #e8f0ff;
  --ui-text: #1f2329;
  --ui-text-secondary: #646a73;
  --ui-text-tertiary: #8f959e;
  --ui-text-disabled: #c9cdd4;
  --ui-border: #dee0e3;
  --ui-divider: #ebecef;
  --ui-surface: #fff;
  --ui-surface-subtle: #f5f6f7;
  --ui-workspace: #f2f3f5;
  --ui-danger: #d83931;
  --ui-warning: #d46b08;
  height: 100dvh;
  min-height: 0;
  display: grid;
  grid-template-rows: 45px minmax(0, 1fr);
  overflow: hidden;
  background: var(--ui-surface);
  color: var(--ui-text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Arial, sans-serif;
  font-size: 14px;
  line-height: 1.5;
}
.app-header {
  position: relative;
  z-index: 15;
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0 12px;
  border-bottom: 1px solid var(--ui-divider);
  background: var(--ui-surface);
}
.brand-block { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.brand-mark { width: 22px; height: 22px; display: grid; place-items: center; flex: 0 0 22px; border-radius: 5px; background: var(--ui-primary); color: #fff; font-size: 11px; font-weight: 700; }
.brand-block h1 { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; white-space: nowrap; }
.header-links { display: flex; align-items: center; gap: 6px; margin-left: auto; }
.workspace-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; min-width: 0; }
.batch-layout-switch { display: inline-flex; align-items: center; gap: 2px; min-height: 30px; padding: 2px; border: 1px solid var(--ui-divider); border-radius: 6px; background: var(--ui-surface-subtle); }
.batch-layout-switch > span { padding: 0 6px; color: var(--ui-text-tertiary); font-size: 10px; white-space: nowrap; }
.batch-layout-button { min-height: 24px; border: 0; border-radius: 4px; padding: 0 7px; background: transparent; color: var(--ui-text-secondary); font: inherit; font-size: 11px; cursor: pointer; }
.batch-layout-button:hover:not(:disabled) { background: #fff; color: var(--ui-text); }
.batch-layout-button-active:disabled { background: #fff; color: var(--ui-primary); box-shadow: 0 0 0 1px var(--ui-divider); }
.batch-layout-button:disabled:not(.batch-layout-button-active) { cursor: not-allowed; color: var(--ui-text-disabled); }
.button {
  min-height: 32px;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 0 11px;
  background: transparent;
  color: var(--ui-text);
  font: inherit;
  font-size: 13px;
  line-height: 30px;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  transition: border-color .12s ease, background-color .12s ease, color .12s ease;
}
.button:hover:not(:disabled) { background: var(--ui-surface-subtle); }
.button:active:not(:disabled) { background: #e8eaed; }
.button:focus-visible,
.template-item:focus-visible,
.template-more-button:focus-visible,
.editor-tab:focus-visible,
.data-source-row:focus-visible,
.batch-layout-button:focus-visible,
.action-menu-item:focus-visible { outline: 2px solid rgba(51, 112, 255, .42); outline-offset: 1px; }
.button:disabled,
.template-item:disabled,
.template-more-button:disabled,
.data-source-row:disabled,
.action-menu-item:disabled { cursor: not-allowed; color: var(--ui-text-disabled); background: var(--ui-surface-subtle); border-color: var(--ui-divider); }
.header-link { display: inline-flex; align-items: center; justify-content: center; text-decoration: none; }
.button-primary { border-color: var(--ui-primary); background: var(--ui-primary); color: #fff; }
.button-primary:hover:not(:disabled) { border-color: var(--ui-primary-hover); background: var(--ui-primary-hover); }
.button-primary:active:not(:disabled) { border-color: var(--ui-primary-pressed); background: var(--ui-primary-pressed); }
.save-button-spinner { display: inline-block; width: 12px; height: 12px; flex: 0 0 12px; margin-right: 6px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; vertical-align: -2px; animation: status-spin .8s linear infinite; }
.button-danger { border-color: var(--ui-danger); background: var(--ui-danger); color: #fff; }
.button-danger:hover:not(:disabled) { border-color: #b42318; background: #b42318; }
.button-secondary, .button-outline { border-color: var(--ui-border); background: #fff; }
.button-secondary:hover:not(:disabled), .button-outline:hover:not(:disabled) { border-color: #b7bac0; background: var(--ui-surface-subtle); }
.button-tertiary, .button-quiet { color: var(--ui-text-secondary); }
.back-button { justify-self: start; padding-left: 4px; }
.status-line {
  position: fixed;
  z-index: 60;
  left: 50%;
  top: 112px;
  /* 宽度按内容收缩再受上限约束：缺省 auto 时长主行会被次行的 100% 基宽挤成一字一行。 */
  width: max-content;
  max-width: min(620px, calc(100vw - 24px));
  box-sizing: border-box;
  min-height: 36px;
  display: flex;
  /* 次行 flex-basis 为 100%，必须允许换行才真的独占一行（否则挤压主行）。 */
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 12px 16px;
  border: 1px solid var(--ui-divider);
  border-radius: 6px;
  background: #fff;
  box-shadow: 0 4px 12px rgba(31, 35, 41, .14);
  color: var(--ui-text);
  font-size: 14px;
  line-height: 20px;
  overflow-wrap: anywhere;
  transform: translateX(-50%);
}
.status-indicator { width: 18px; height: 18px; flex: 0 0 18px; color: #2ea121; }
.status-line-error .status-indicator { color: var(--ui-danger); }
.status-line-warning .status-indicator { color: var(--ui-warning); }
.status-line-info .status-indicator { color: var(--ui-primary); }
.status-line-success .status-indicator { color: #2ea121; }
.status-line-progress .status-indicator { color: var(--ui-primary); animation: status-spin .8s linear infinite; }
@keyframes status-spin { to { transform: rotate(360deg); } }
.status-primary { flex: 1 1 auto; min-width: 0; }
/* 次行是原因，单行省略，不把气泡撑高；order 让它排在按钮之后独占一行 */
.status-detail {
  order: 1;
  flex: 0 0 100%;
  box-sizing: border-box;
  min-width: 0;
  padding-left: 26px;
  color: var(--ui-text-secondary);
  font-size: 13px;
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-retry-button { border: 0; padding: 0 2px; background: transparent; color: var(--ui-primary); font: inherit; font-weight: 500; cursor: pointer; }
.status-retry-button:hover { color: var(--ui-primary-hover); }
.workspace {
  --workspace-sidebar-width: 188px;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: var(--workspace-sidebar-width) minmax(0, 1fr);
  overflow: hidden;
  background: var(--ui-surface);
}
.workspace-edit { --workspace-sidebar-width: 190px; }
.sidebar { min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; border-right: 1px solid var(--ui-divider); background: #fafbfc; }
.sidebar-section { min-width: 0; padding: 12px 10px; }
.sidebar-title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 28px; margin-bottom: 6px; }
.sidebar-title { font-size: 13px; font-weight: 600; }
.sidebar-count { color: var(--ui-text-tertiary); font-size: 11px; }
.template-section { flex: 1; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; padding: 8px 7px; }
.template-section .sidebar-title-row { padding: 0 3px; }
.template-list { min-height: 0; overflow: auto; padding: 0 1px 8px; scrollbar-width: thin; }
.template-directory-row { position: relative; border: 1px solid transparent; border-radius: 6px; }
.template-directory-row + .template-directory-row { margin-top: 2px; }
.template-directory-row-active { border-color: #baceff; background: #fff; }
.template-directory-row-active::before { content: ""; position: absolute; z-index: 2; left: -1px; top: 8px; bottom: 8px; width: 3px; border-radius: 0 2px 2px 0; background: var(--ui-primary); }
.template-item { width: 100%; min-height: 46px; display: flex; align-items: center; border: 1px solid transparent; border-radius: 6px; padding: 7px 32px 7px 9px; background: transparent; color: inherit; text-align: left; font: inherit; cursor: pointer; }
.template-item:hover:not(:disabled) { background: var(--ui-surface-subtle); }
.template-item-active { background: #fff; }
.template-item-copy { min-width: 0; display: grid; gap: 2px; }
.template-item-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ui-text); font-size: 13px; font-weight: 500; }
.template-item-copy small { min-width: 0; display: flex; align-items: center; gap: 5px; overflow: hidden; color: var(--ui-text-tertiary); font-size: 11px; white-space: nowrap; }
.template-layout-label { overflow: hidden; text-overflow: ellipsis; }
.default-tag, .readonly-tag { flex: 0 0 auto; border-radius: 3px; padding: 0 4px; background: #eaf8ef; color: #1f6f43; font-size: 10px; line-height: 17px; }
.template-more-anchor { position: absolute; z-index: 4; top: 7px; right: 5px; }
.template-more-button { width: 30px; height: 30px; border: 0; border-radius: 5px; background: transparent; color: var(--ui-text-secondary); font: inherit; font-size: 17px; letter-spacing: 1px; cursor: pointer; opacity: 0; }
.template-directory-row:hover .template-more-button,
.template-directory-row:focus-within .template-more-button,
.template-directory-row-active .template-more-button { opacity: 1; }
.template-more-button:hover { background: var(--ui-surface-subtle); }
.template-create { position: relative; padding-top: 8px; border-top: 1px solid var(--ui-divider); }
.button-new-template { width: 100%; }
.template-create-error { display: grid; gap: 5px; margin-top: 7px; padding: 7px 8px; border-radius: 5px; background: #fff2f0; color: #8f2520; font-size: 11px; line-height: 16px; }
.template-create-error button { width: fit-content; border: 0; padding: 0; background: transparent; color: var(--ui-primary); font: inherit; font-weight: 500; cursor: pointer; }
.template-create-error button:disabled { color: var(--ui-text-disabled); cursor: not-allowed; }
.action-menu { position: absolute; z-index: 25; min-width: 148px; padding: 5px; border: 1px solid var(--ui-divider); border-radius: 7px; background: #fff; box-shadow: 0 6px 18px rgba(31, 35, 41, .12); }
.action-menu-right { top: 36px; right: 0; }
.template-action-menu { top: 32px; right: -2px; }
.template-create-menu { right: 0; bottom: 40px; left: 0; width: auto; }
.template-create-menu .action-menu-item { align-items: flex-start; }
.template-create-menu .action-menu-item span { min-width: 0; }
.template-create-menu .action-menu-item small { white-space: normal; }
.action-menu-item { width: 100%; min-height: 32px; display: flex; align-items: center; border: 0; border-radius: 5px; padding: 6px 9px; background: transparent; color: var(--ui-text); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.action-menu-item:hover:not(:disabled) { background: var(--ui-surface-subtle); }
.action-menu-item > span { display: grid; gap: 1px; }
.action-menu-item strong { font-size: 13px; font-weight: 500; }
.action-menu-item small { color: var(--ui-text-tertiary); font-size: 11px; }
.action-menu-danger { margin-top: 4px; border-top: 1px solid var(--ui-divider); border-radius: 0 0 5px 5px; color: var(--ui-danger); }
.editor-tabs { flex: 0 0 44px; display: flex; gap: 10px; padding: 0 10px; border-bottom: 1px solid var(--ui-divider); background: #fff; }
.editor-tab { position: relative; border: 0; padding: 0 1px; background: transparent; color: var(--ui-text-secondary); font: inherit; font-size: 13px; cursor: pointer; }
.editor-tab-active { color: var(--ui-text); font-weight: 500; }
.editor-tab-active::after { content: ""; position: absolute; right: 0; bottom: 0; left: 0; height: 2px; background: var(--ui-primary); }
.editor-content { flex: 1; min-height: 0; overflow: auto; padding: 10px; background: #fff; scrollbar-width: thin; }
.editor-group-title { display: block; margin: 0 0 5px; color: var(--ui-text-tertiary); font-size: 11px; font-weight: 500; }
.editor-group-system { margin-top: 14px; }
.data-source-row { width: 100%; min-width: 0; min-height: 34px; display: flex; align-items: center; justify-content: space-between; gap: 8px; border: 0; border-radius: 5px; padding: 0 7px; background: transparent; color: var(--ui-text); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.data-source-row:hover { background: var(--ui-surface-subtle); }
.source-main { min-width: 0; display: flex; align-items: center; gap: 7px; }
.source-main > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.source-symbol { width: 20px; height: 20px; display: grid; place-items: center; flex: 0 0 20px; border-radius: 4px; background: #edf3ff; color: #4569a8; font-size: 10px; }
.component-symbol { background: #eef7f2; color: #397455; }
.data-source-row small { flex: 0 0 auto; color: var(--ui-text-tertiary); font-size: 10px; }
.data-source-row.component-row { min-height: 42px; cursor: grab; }
.data-source-row.component-row:active { cursor: grabbing; }
.empty-copy, .component-hint { color: var(--ui-text-tertiary); font-size: 11px; }
.component-hint { margin: 0 0 10px; line-height: 17px; }
.component-group + .component-group { margin-top: 13px; }
.component-copy { min-width: 0; display: grid; gap: 1px; overflow: visible; white-space: normal; }
.component-copy > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.component-copy > small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.status-chip { display: inline-flex; width: fit-content; align-items: center; border: 1px solid var(--ui-border); border-radius: 4px; padding: 1px 5px; color: var(--ui-text-secondary); font-size: 10px; white-space: nowrap; }
.status-saved { border-color: #c7e5cf; color: #28723d; }
.status-unsaved { border-color: #f1d4a6; color: #9a5f08; }
.status-fallback { border-color: #f2c4c1; color: #9a302a; }
.workspace-main { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.workspace-toolbar { flex: 0 0 auto; min-height: 48px; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 12px 7px 16px; border-bottom: 1px solid var(--ui-divider); background: #fff; }
.workspace-heading { min-width: 0; display: grid; gap: 1px; }
.workspace-title-line { min-width: 0; display: flex; align-items: center; gap: 7px; }
.workspace-heading h2 { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 20px; font-weight: 600; }
.workspace-heading span { color: var(--ui-text-tertiary); font-size: 10px; line-height: 14px; }
.workspace-heading .status-saved { color: #28723d; }
.canvas-stage { position: relative; flex: 1; height: 100%; min-height: 0; overflow: hidden; background: var(--ui-workspace); }
.designer-host { position: absolute; z-index: 1; inset: 0; height: 100%; min-height: 0; overflow: hidden; background: #fff; opacity: 1; }
.designer-host-preview { opacity: 0; pointer-events: none; }
.canvas-rebind-mask { position: absolute; z-index: 3; inset: 0; display: grid; place-items: center; background: rgba(255, 255, 255, 0.72); pointer-events: none; }
.canvas-rebind-hint { padding: 6px 14px; border-radius: 999px; background: rgba(31, 35, 41, 0.78); color: #fff; font-size: 12px; line-height: 18px; }
.designer-host print-designer { display: block; width: 100%; height: 100%; min-height: 0; }
.preview-surface { position: absolute; z-index: 2; inset: 0; overflow: auto; padding: 18px 16px 0; background: var(--ui-workspace); scrollbar-width: thin; }
.preview-stale-action { position: sticky; z-index: 1; top: 0; display: flex; justify-content: center; padding-bottom: 12px; }
.preview-paper-wrap { min-height: 100%; display: flex; justify-content: center; align-items: flex-start; }
.preview-paper-size { position: relative; flex: 0 0 auto; }
.preview-frame { position: absolute; top: 0; left: 0; display: block; overflow: hidden; border: 0; background: transparent; box-shadow: none; transform-origin: top left; }
.preview-empty { min-height: 100%; display: grid; place-content: center; justify-items: center; gap: 7px; padding: 24px; color: var(--ui-text-tertiary); font-size: 12px; text-align: center; }
.preview-empty strong { color: var(--ui-text-secondary); font-size: 14px; font-weight: 600; }
.decision-overlay { position: fixed; inset: 0; z-index: 50; display: grid; place-items: center; padding: 20px; background: rgba(31, 35, 41, .46); }
.decision-card { width: min(420px, 100%); border: 1px solid var(--ui-divider); border-radius: 8px; padding: 20px; background: #fff; box-shadow: 0 12px 32px rgba(31, 35, 41, .18); }
.decision-card h2 { margin: 0; font-size: 16px; font-weight: 600; }
.decision-card p { margin: 10px 0 20px; color: var(--ui-text-secondary); font-size: 13px; line-height: 1.6; }
.decision-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.authorization-overlay .decision-actions a.button { display: inline-flex; align-items: center; justify-content: center; text-decoration: none; }
.authorization-overlay { position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center; box-sizing: border-box; width: 100vw; max-width: 100vw; padding: 20px; background: rgba(31, 35, 41, .46); }
.authorization-overlay .decision-card { box-sizing: border-box; width: min(420px, 100%); min-width: 0; }
.trial-renewal-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.trial-renewal-close { display: inline-grid; place-items: center; flex: 0 0 32px; width: 32px; min-height: 32px; padding: 0; color: var(--ui-text-secondary); }
.authorization-overlay .decision-actions .button:focus-visible,
.trial-renewal-close:focus-visible { outline: none; }
.trial-renewal-close svg { width: 16px; height: 16px; }
.trial-renewal-description { white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 560px) {
  .authorization-overlay .decision-card { width: calc(100vw - 40px); max-width: calc(100vw - 40px); }
}
.authorization-error { color: var(--ui-danger) !important; }
.authorization-frame-overlay { position: fixed; inset: 0; z-index: 100; display: grid; grid-template-rows: auto minmax(0, 1fr); min-width: 0; background: var(--ui-surface); }
.authorization-frame-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 45px; padding: 6px 12px; border-bottom: 1px solid var(--ui-divider); color: var(--ui-text-secondary); }
.authorization-frame { display: block; width: 100%; height: 100%; min-width: 0; border: 0; background: var(--ui-surface); }
.template-management-card { width: min(400px, 100%); }
.template-name-field { display: grid; gap: 7px; margin: -4px 0 20px; color: var(--ui-text-secondary); font-size: 12px; }
.template-name-input { width: 100%; height: 34px; border: 1px solid var(--ui-border); border-radius: 6px; padding: 0 10px; background: #fff; color: var(--ui-text); font: inherit; font-size: 13px; outline: none; }
.template-name-input:hover { border-color: #8f959e; }
.template-name-input:focus { border-color: var(--ui-primary); box-shadow: 0 0 0 2px rgba(51, 112, 255, .14); }
@media (max-width: 760px) {
  .workspace { --workspace-sidebar-width: 164px; }
  .workspace-edit { --workspace-sidebar-width: 156px; }
  .app-header { padding: 0 9px; }
  .workspace-toolbar { align-items: flex-start; padding: 6px 8px 6px 10px; }
  .workspace-heading { padding-top: 2px; }
  .workspace-actions { gap: 4px; }
  .button { padding: 0 8px; }
  .template-section { padding-right: 5px; padding-left: 5px; }
  .template-item { padding-left: 7px; }
  .template-item-copy small .template-layout-label { display: none; }
  .preview-surface { padding: 12px 10px 0; }
}
@media (max-width: 560px) {
  .app-shell { min-width: 320px; }
  .workspace, .workspace-edit { grid-template-columns: 148px minmax(0, 1fr); }
  .workspace-toolbar { flex-wrap: wrap; }
  .workspace-actions .button { padding: 0 6px; font-size: 12px; }
  .workspace-toolbar { padding-right: 8px; padding-left: 10px; }
}
@media (prefers-reduced-motion: reduce) {
  .button { transition: none; }
  .status-line-progress .status-indicator { animation: none; }
  .save-button-spinner { animation: none; }
}
/* 侧边栏窄容器降级：极窄时模板/操作区改为顶部堆叠，画布占满剩余高度 */
@media (max-width: 430px) {
  .workspace, .workspace-edit { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .sidebar { max-height: 168px; overflow-y: auto; border-right: 0; border-bottom: 1px solid var(--ui-border); }
  .workspace-toolbar { padding: 5px 6px; }
  .workspace-heading span { font-size: 11px; }
  .workspace-actions { flex-wrap: wrap; justify-content: flex-end; }
  .preview-surface { padding: 8px 6px 0; }
  .status-line { padding: 6px 8px; font-size: 11px; }
}
/* Approved field-unit design: compact neutral fields and warm detail containers. */
.source-panel { padding: 14px 12px; }
.source-search { display: flex; align-items: center; gap: 8px; height: 34px; margin-bottom: 18px; padding: 0 10px; border: 1px solid #e9ecf0; border-radius: 5px; background: #f7f8fa; }
.source-search svg { width: 15px; height: 15px; fill: none; stroke: #9299a5; stroke-width: 1.5; flex-shrink: 0; }
.source-search input { width: 100%; min-width: 0; border: 0; outline: 0; background: transparent; font: inherit; font-size: 12px; color: #20242b; }
.source-search:focus-within { border-color: #3370ff; }
.source-search input::placeholder { color: #9299a5; }
.source-section-heading { display: flex; justify-content: space-between; margin-bottom: 10px; }
.source-section-heading span { font-weight: 400; color: #a0a6b0; font-size: 10px; }
.source-panel .data-source-row { min-height: 38px; margin-bottom: 7px; padding: 0 11px; border: 1px solid #e7eaf0; border-radius: 5px; font-size: 12px; background: white; gap: 8px; }
.source-panel .data-source-row:hover:not(:disabled) { background: #f6f8fc; border-color: #cbd6ed; }
.source-panel .data-source-row:active:not(:disabled) { background: #e8f0ff; }
.source-type-letter { width: 16px; flex: 0 0 16px; color: #7a8290; font: 13px/16px Arial, sans-serif; }
.source-type-icon { width: 17px; height: 17px; flex: 0 0 17px; fill: none; stroke: currentColor; stroke-width: 1.3; }
.source-copy-icon { width: 15px; height: 15px; flex: 0 0 15px; fill: none; stroke: #9299a5; stroke-width: 1.25; }
.source-panel .data-source-row:hover .source-copy-icon { stroke: #3370ff; }
.detail-source-group { margin: 12px 0; border: 1px solid #ebdcc6; border-radius: 6px; background: #fffbf5; overflow: hidden; }
.source-panel .detail-source-summary { min-height: 42px; margin: 0; border: 0; border-radius: 0; background: transparent; color: #6b512f; cursor: pointer; list-style: none; gap: 5px; }
.detail-source-summary::-webkit-details-marker { display: none; }
.detail-source-summary .source-main { flex: 1; font-weight: 500; }
.source-link-icon { color: #a57b3d; }
.source-panel .detail-source-summary:hover { background: #faf2e7; }
.source-panel .detail-source-count { font-size: 10px; color: #a18a69; }
.source-chevron { width: 12px; height: 12px; flex: 0 0 12px; fill: none; stroke: #aa8b5a; stroke-width: 1.4; }
.detail-source-group[open] .source-chevron { transform: rotate(90deg); }
.detail-source-fields { padding: 0 8px 3px; }
.source-panel .detail-source-child { min-height: 54px; padding: 8px 10px; border-color: #e8dfd1; align-items: center; }
.detail-field-copy { min-width: 0; display: grid; gap: 6px; }
.detail-field-copy .source-type-letter { color: #998265; }
.source-placeholder { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: #a28a68; font-size: 10px; line-height: 14px; }
.detail-source-child .source-copy-icon { align-self: flex-end; stroke: #b2915e; margin-bottom: 2px; }
.source-panel-hint { margin: 16px 0 0; color: #9299a5; font-size: 10px; line-height: 16px; }
.source-panel .data-source-row:focus-visible { outline: 2px solid #3370ff; outline-offset: 1px; }
.source-panel .data-source-row:disabled { color: #a7adb6; background: #f7f8fa; cursor: not-allowed; }
</style>
