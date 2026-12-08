import { useEffect, useId, useRef, useState } from "react";
import { FileInput, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { FileIcon } from "@/components/files/FileIcon";
import { formatFileSize, formatFullDate } from "@/lib/files/fileFormatting";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import type { ChannelImportQueueResult, ChannelImportSaveUpdate, ChannelImportScope, ChannelImportSelection, scanExistingChannelFiles, ScanProgress } from "@/lib/storage/channelImport";
import { isIndexReady } from "@/lib/telegram/indexReadiness";
import { retryIndexDiscovery } from "@/lib/telegram/bootstrap";
import { logger } from "@/lib/logger";
import { useAuthStore } from "@/stores/authStore";
import { useFileStore } from "@/stores/fileStore";

type ScanState =
  | { status: "idle" | "cancelled" | "failed" | "stale" | "empty-at-confirmation" }
  | { status: "scanning"; progress?: ScanProgress }
  | {
    status: "complete";
    result: Awaited<ReturnType<typeof scanExistingChannelFiles>>;
    scope: ChannelImportScope;
  };

interface Props {
  channelId: string | null;
  disabled: boolean;
  buttonClassName: string;
  onConfirmImport: (
    selection: ChannelImportSelection,
    signal: AbortSignal,
    onSaveUpdate: (update: ChannelImportSaveUpdate) => void,
  ) => Promise<ChannelImportQueueResult>;
}

export function ImportExistingFilesDialog({
  channelId, disabled, buttonClassName, onConfirmImport,
}: Props) {
  const { t, i18n } = useTranslation("settings", { keyPrefix: "storage.channel" });
  const resultsHeadingId = useId();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [state, setState] = useState<ScanState>({ status: "idle" });
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const request = useRef<AbortController | null>(null);
  const isAuthenticated = useAuthStore((auth) => auth.isAuthenticated);
  const phoneNumber = useAuthStore((auth) => auth.phoneNumber);
  const sessionString = useAuthStore((auth) => auth.sessionString);
  const indexLoadState = useFileStore((store) => store.indexLoadState);
  const indexReady = isIndexReady({ indexLoadState });
  const previewIsStale = state.status === "complete" && (
    !isAuthenticated || state.scope.phoneNumber !== phoneNumber ||
    state.scope.sessionString !== sessionString || state.scope.channelId !== channelId
  );

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (previewIsStale) setState({ status: "stale" });
  }, [previewIsStale]);

  useEffect(() => {
    if (retryAt === null) return;
    const timer = setTimeout(() => setRetryAt(null), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);

  function cancelScan() {
    request.current?.abort();
    request.current = null;
    setConfirming(false);
    setState({ status: "cancelled" });
  }

  function changeOpen(next: boolean) {
    if (!next) cancelScan();
    else setState({ status: "idle" });
    setOpen(next);
  }

  async function startScan() {
    if (!channelId || disabled || request.current || (retryAt !== null && retryAt > Date.now())) return;
    const auth = useAuthStore.getState();
    if (!auth.isAuthenticated) return;
    const scope: ChannelImportScope = { channelId, phoneNumber: auth.phoneNumber, sessionString: auth.sessionString };
    const controller = new AbortController();
    request.current = controller;
    setState({ status: "scanning" });

    try {
      const { scanExistingChannelFiles, ChannelImportRateLimitError } =
        await import("@/lib/storage/channelImport");
      try {
        const result = await scanExistingChannelFiles({
          channelId,
          signal: controller.signal,
          onProgress: (progress) => {
            if (!controller.signal.aborted) setState({ status: "scanning", progress });
          },
        });
        if (controller.signal.aborted) return;
        setState(result.status === "complete" ? { status: "complete", result, scope } : { status: "cancelled" });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ChannelImportRateLimitError) setRetryAt(error.retryAt);
        throw error;
      }
    } catch {
      if (!controller.signal.aborted) {
        logger.warn("[channel import] scan failed");
        setState({ status: "failed" });
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const retryTime = retryAt === null ? null : new Intl.DateTimeFormat(i18n.language, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(retryAt);
  const scanning = state.status === "scanning";
  const candidates = state.status === "complete" && !previewIsStale ? state.result.candidates : null;
  const eligibleCount = candidates?.length ?? null;
  const locale = i18n.resolvedLanguage || i18n.language;
  const importBlockedReason = disabled || !indexReady
    ? t("importScan.indexNotReady", "Wait for the drive index to be ready before importing.")
    : null;

  async function confirmImport() {
    if (disabled || request.current || state.status !== "complete" || !candidates?.length) return;
    const auth = useAuthStore.getState();
    if (!auth.isAuthenticated || auth.phoneNumber !== state.scope.phoneNumber ||
        auth.sessionString !== state.scope.sessionString || state.scope.channelId !== channelId) {
      setState({ status: "stale" });
      return;
    }
    if (!isIndexReady()) return;

    const controller = new AbortController();
    request.current = controller;
    setConfirming(true);
    try {
      let saveToastId: string | number | undefined;
      const result = await onConfirmImport({ scope: state.scope, candidates }, controller.signal, (update) => {
        switch (update.status) {
          case "queued":
            saveToastId = toast.info(t("importScan.queued", {
              count: update.added,
              defaultValue: "Added {{count}} to My Drive. Index save queued.",
            }), { id: saveToastId, duration: 4500, action: null });
            break;
          case "committed":
            toast.success(t("importScan.saved", {
              count: update.added,
              defaultValue: "Import complete. Saved {{count}} to the channel index.",
            }), { id: saveToastId, duration: 4500, action: null });
            break;
          case "failed":
            toast.error(t("importScan.saveFailed", {
              count: update.added,
              defaultValue: "Added {{count}} to My Drive. The channel index could not be saved.",
            }), {
              id: saveToastId,
              duration: Infinity,
              action: {
                label: t("importScan.retrySave", "Retry save"),
                onClick: (event) => {
                  event.preventDefault();
                  void update.retry().catch((error: unknown) => {
                    logger.warn("[channel import] could not retry index save", error);
                  });
                },
              },
            });
            break;
          case "cancelled":
            if (saveToastId !== undefined) toast.dismiss(saveToastId);
            break;
        }
      });
      if (controller.signal.aborted) return;

      switch (result.status) {
        case "queued":
          changeOpen(false);
          break;
        case "empty":
          setState({ status: "empty-at-confirmation" });
          break;
        case "stale":
          setState({ status: "stale" });
          break;
        case "index-not-ready":
          toast.info(t("importScan.indexNotReady", "Wait for the drive index to be ready before importing."));
          break;
      }
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        logger.warn("[channel import] could not queue import", error);
        toast.error(t("importScan.confirmFailed", "Could not add these files. Try again."));
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setConfirming(false);
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" className={buttonClassName} disabled={disabled}>
          <FileInput className="h-3.5 w-3.5" />
          {t("importExistingFiles", "Import existing files")}
        </Button>
      </DialogTrigger>
      <DialogContent
        className={eligibleCount ? "grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)_auto_auto]" : undefined}
      >
        <DialogHeader>
          <DialogTitle>{t("importExistingFiles", "Import existing files")}</DialogTitle>
          <DialogDescription>
            {t("importScan.description", { channelId, defaultValue: "Scan storage channel {{channelId}} for files that can be imported." })}
          </DialogDescription>
        </DialogHeader>
        <div role="status" aria-live="polite">
          {scanning && (
            <p className="flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {t("importScan.progress", {
                checked: state.progress?.messagesChecked ?? 0,
                found: state.progress?.eligible ?? 0,
                defaultValue: "Messages checked: {{checked}}. Eligible files: {{found}}.",
              })}
            </p>
          )}
          {retryTime && t("importScan.rateLimited", { time: retryTime, defaultValue: "Telegram limited this scan. Try again after {{time}}." })}
          {state.status === "failed" && !retryTime && t("importScan.failed", "The scan couldn't finish. Try again.")}
          {state.status === "cancelled" && t("importScan.cancelled", "Scan cancelled.")}
          {(previewIsStale || state.status === "stale") && (
            <p className="text-sm text-muted-foreground">
              {t("importScan.stale", "The account or channel changed. Scan again to continue.")}
            </p>
          )}
          {state.status === "empty-at-confirmation" && (
            <p className="text-sm text-muted-foreground">
              {t("importScan.nothingToImport", "No new files to import.")}
            </p>
          )}
          {eligibleCount === 0 && (
            <p className="text-sm text-muted-foreground">
              {t("importScan.empty", "No new files found.")}
            </p>
          )}
          {eligibleCount !== null && eligibleCount > 0 && (
            <h3 id={resultsHeadingId} className="text-sm font-semibold">
              {t("importScan.found", {
                count: eligibleCount,
                defaultValue: "Eligible files found: {{count}}.",
              })}
            </h3>
          )}
        </div>
        {candidates && candidates.length > 0 && (
          <ul
            aria-labelledby={resultsHeadingId}
            tabIndex={0}
            className="custom-scrollbar max-h-[24rem] min-h-0 min-w-0 overflow-y-auto overscroll-contain divide-y divide-slate-100 rounded-xl border border-slate-200/70 bg-[#f8fafc] text-xs focus-visible:outline-ring dark:divide-white/[0.06] dark:border-white/[0.06] dark:bg-[#0c0d0f]"
          >
            {candidates.map(({ channelId, messageId, metadata }) => (
              <li key={`${channelId}:${messageId}`} className="flex min-w-0 items-center gap-3 px-3.5 py-2">
                <span aria-hidden="true" className="shrink-0">
                  <FileIcon name={metadata.filename} mime={metadata.mimeType} size="sm" bare />
                </span>
                <div className="min-w-0">
                  <p className="font-medium [overflow-wrap:anywhere]">{metadata.filename}</p>
                  <p className="flex flex-wrap gap-x-2 text-muted-foreground">
                    <span>{metadata.sizeBytes === 0 ? "0 B" : formatFileSize(metadata.sizeBytes)}</span>
                    <span>{metadata.messageDate === null ? "—" : formatFullDate(metadata.messageDate, locale)}</span>
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
        {eligibleCount !== null && eligibleCount > 0 && (
          <div className="space-y-1 text-sm text-muted-foreground">
            <p>{t("importScan.myDriveNote", "These files will appear in My Drive.")}</p>
            {importBlockedReason && <p role="status">{importBlockedReason}</p>}
            {!disabled && channelId && indexLoadState === "incomplete" && (
              <Button variant="outline" size="sm" onClick={() => retryIndexDiscovery(channelId)}>
                {t("importScan.retryIndex", "Retry loading index")}
              </Button>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={scanning ? cancelScan : () => changeOpen(false)}>
            {scanning
              ? t("importScan.cancel", "Cancel scan")
              : eligibleCount
                ? t("importScan.cancelImport", "Cancel")
                : t("importScan.close", "Close")}
          </Button>
          {eligibleCount !== null && eligibleCount > 0 && (
            <Button onClick={() => void confirmImport()} disabled={confirming || importBlockedReason !== null}>
              {confirming && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
              {t("importScan.confirm", "Import files")}
            </Button>
          )}
          {!scanning && state.status !== "complete" && state.status !== "empty-at-confirmation" && (
            <Button onClick={() => void startScan()} disabled={retryAt !== null || disabled || !isAuthenticated}>
              {state.status === "failed" || state.status === "cancelled"
                ? t("importScan.retry", "Retry")
                : t("importScan.start", "Scan channel")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
