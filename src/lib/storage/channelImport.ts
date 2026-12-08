import { Api } from "telegram";
import { useAuthStore } from "@/stores/authStore";
import { useFileStore } from "@/stores/fileStore";
import { getFileMessageIds } from "../files/segmentHelpers";
import { logger } from "../logger";
import { getStorageChannelId } from "../telegram/channelManager";
import { walkChannelHistory } from "../telegram/channelHistory";
import { getClient } from "../telegram/client";
import { isIndexReady } from "../telegram/indexReadiness";
import { canonicalChannelId } from "../telegram/peerId";
import { parseFloodWaitSeconds } from "../telegram/rateLimit";
import type { TeleFile } from "../types";
import { enqueueSave, getIndexQueue } from "./indexQueue";
import { CHANNEL_IMPORT_FILE_ID_PREFIX, resolveChannelInputPeer, withTimeout } from "./metadataStore";
import { getDeletedMessageIds } from "./tombstones";

export interface ChannelImportCandidate {
  channelId: string;
  messageId: number;
  message: Api.Message;
  metadata: {
    filename: string;
    sizeBytes: number | null;
    mimeType: string;
    /** Unix timestamp in milliseconds, matching the drive index. */
    messageDate: number | null;
  };
}

export interface ChannelImportScope {
  channelId: string;
  phoneNumber: string | null;
  sessionString: string | null;
}

export interface ChannelImportSelection {
  scope: ChannelImportScope;
  candidates: readonly ChannelImportCandidate[];
}

export interface ScanProgress {
  pages: number;
  messagesChecked: number;
  documentsFound: number;
  alreadyIndexed: number;
  permanentlyDeleted: number;
  teleDriveManaged: number;
  eligible: number;
}

interface ScanOptions {
  channelId?: string;
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
}

const retryDeadlines = new WeakMap<ReturnType<typeof getClient>, number>();

class ChannelImportContextChangedError extends Error {}

export class ChannelImportRateLimitError extends Error {
  constructor(readonly retryAt: number) {
    super("Telegram rate-limited the channel scan");
  }
}

function isCurrentImportAccount({ phoneNumber, sessionString }: Omit<ChannelImportScope, "channelId">): boolean {
  const auth = useAuthStore.getState();
  return auth.isAuthenticated && auth.phoneNumber === phoneNumber && auth.sessionString === sessionString;
}

async function requireActiveChannel({
  phoneNumber,
  sessionString,
  channelId,
}: Omit<ChannelImportScope, "channelId"> & { channelId?: string }) {
  const activeChannelId = await getStorageChannelId(phoneNumber);
  if (!isCurrentImportAccount({ phoneNumber, sessionString }) || !activeChannelId ||
      (channelId && canonicalChannelId(activeChannelId) !== canonicalChannelId(channelId))) {
    throw new ChannelImportContextChangedError("The storage account or channel is no longer active");
  }
  return canonicalChannelId(activeChannelId);
}

function getIndexedMessageIds(
  channelId: string,
  files: readonly TeleFile[] = useFileStore.getState().files,
): Set<number> {
  return new Set(
    files
      .filter((file) => file.channelId && canonicalChannelId(file.channelId) === channelId)
      .flatMap(getFileMessageIds),
  );
}

type ChannelImportBlocker = "stale" | "index-not-ready" | "empty";

type ChannelImportReadiness =
  | { status: ChannelImportBlocker }
  | { status: "ready"; candidates: ChannelImportCandidate[] };

export type ChannelImportQueueResult =
  | { status: ChannelImportBlocker | "cancelled" }
  | { status: "queued"; added: number };

export type ChannelImportSaveUpdate =
  | { status: "queued" | "committed"; added: number }
  | { status: "failed"; added: number; retry: () => Promise<void> }
  | { status: "cancelled" };

async function resolveImportTarget(scope: ChannelImportScope): Promise<string | null> {
  try {
    return await requireActiveChannel(scope);
  } catch (error) {
    if (error instanceof ChannelImportContextChangedError) return null;
    throw error;
  }
}

function checkCurrentSelection(
  channelId: string,
  candidates: readonly ChannelImportCandidate[],
  store: Pick<ReturnType<typeof useFileStore.getState>, "files" | "indexLoadState">,
): ChannelImportReadiness {
  if (candidates.some((candidate) => canonicalChannelId(candidate.channelId) !== channelId)) {
    return { status: "stale" };
  }
  if (!isIndexReady(store)) return { status: "index-not-ready" };

  const indexedMessageIds = getIndexedMessageIds(channelId, store.files);
  const deletedMessageIds = getDeletedMessageIds(channelId);
  const eligible: ChannelImportCandidate[] = [];

  for (const candidate of candidates) {
    if (indexedMessageIds.has(candidate.messageId) || deletedMessageIds.has(candidate.messageId)) {
      continue;
    }
    eligible.push(candidate);
    indexedMessageIds.add(candidate.messageId);
  }

  return eligible.length ? { status: "ready", candidates: eligible } : { status: "empty" };
}

/** Recheck the selection against the current catalog without changing the drive. */
export async function revalidateChannelImport({
  scope,
  candidates,
}: ChannelImportSelection): Promise<ChannelImportReadiness> {
  const channelId = await resolveImportTarget(scope);
  if (!channelId || !isCurrentImportAccount(scope)) return { status: "stale" };
  return checkCurrentSelection(channelId, candidates, useFileStore.getState());
}

/** Build a root-level drive reference for a revalidated Telegram attachment. */
export function toChannelImportFile(candidate: ChannelImportCandidate): TeleFile {
  const { messageId, metadata } = candidate;
  const channelId = canonicalChannelId(candidate.channelId);
  return {
    id: `${CHANNEL_IMPORT_FILE_ID_PREFIX}${channelId}_${messageId}`,
    channelId,
    messageId,
    name: metadata.filename,
    size: metadata.sizeBytes ?? 0,
    mime: metadata.mimeType,
    uploadedAt: metadata.messageDate ?? 0,
    folderPath: "/",
    starred: false,
    trashed: false,
    archived: false,
  };
}

function saveImportIndex(channelId: string, files: TeleFile[], onFailure?: () => void): void {
  void enqueueSave(channelId, files).catch((error: unknown) => {
    logger.warn("[channel import] index save failed", error);
    onFailure?.();
  });
}

function trackImportSave(
  scope: ChannelImportScope,
  channelId: string,
  additions: TeleFile[],
  onUpdate: (update: ChannelImportSaveUpdate) => void,
): () => void {
  const ids = new Set(additions.map((file) => file.id));
  const added = ids.size;
  let active = true;
  let failed = false;
  let retrying = false;

  function containsImport(files: readonly TeleFile[]): boolean {
    const presentIds = new Set(files.map((file) => file.id));
    return [...ids].every((id) => presentIds.has(id));
  }

  function stop() {
    active = false;
    unsubscribeWrites();
    unsubscribeFiles();
    unsubscribeAuth();
  }

  function cancelTracking() {
    stop();
    onUpdate({ status: "cancelled" });
  }

  function reportFailure() {
    if (!active || failed) return;
    failed = true;
    onUpdate({ status: "failed", added, retry });
  }

  async function retry() {
    if (!active || retrying || !failed) return;
    retrying = true;
    try {
      const target = await resolveImportTarget(scope);
      if (!active) return;
      const store = useFileStore.getState();
      if (target !== channelId || !isCurrentImportAccount(scope) || !containsImport(store.files)) {
        cancelTracking();
        return;
      }
      if (!isIndexReady(store)) return;

      failed = false;
      onUpdate({ status: "queued", added });
      saveImportIndex(channelId, store.files, reportFailure);
    } finally {
      retrying = false;
    }
  }

  const unsubscribeWrites = getIndexQueue(channelId).subscribeToWrites(({ status, files }) => {
    if (!containsImport(files)) return;
    if (status === "failed") {
      reportFailure();
    } else {
      stop();
      onUpdate({ status: "committed", added });
    }
  });
  const unsubscribeFiles = useFileStore.subscribe((store, previous) => {
    if (store.files !== previous.files && !containsImport(store.files)) cancelTracking();
  });
  const unsubscribeAuth = useAuthStore.subscribe(() => {
    if (!isCurrentImportAccount(scope)) cancelTracking();
  });

  onUpdate({ status: "queued", added });
  return reportFailure;
}

/** Add references locally and enqueue one save through the normal index writer. */
export async function queueChannelImport(
  { scope, candidates }: ChannelImportSelection,
  signal?: AbortSignal,
  onSaveUpdate?: (update: ChannelImportSaveUpdate) => void,
): Promise<ChannelImportQueueResult> {
  if (signal?.aborted) return { status: "cancelled" };
  const channelId = await resolveImportTarget(scope);
  if (signal?.aborted) return { status: "cancelled" };
  if (!channelId || !isCurrentImportAccount(scope)) return { status: "stale" };

  // Keep the final store read, duplicate check, merge, and enqueue synchronous.
  // A second confirmation then sees the additions made by the first one.
  const store = useFileStore.getState();
  const selection = checkCurrentSelection(channelId, candidates, store);
  if (selection.status !== "ready") return selection;

  const additions = selection.candidates.map(toChannelImportFile);
  const files = [...store.files, ...additions];
  store.setFiles(files);
  const onFailure = onSaveUpdate ? trackImportSave(scope, channelId, additions, onSaveUpdate) : undefined;
  saveImportIndex(channelId, files, onFailure);
  return { status: "queued", added: additions.length };
}

/** Read documents from the active storage channel without changing its index. */
export async function scanExistingChannelFiles({
  channelId,
  signal,
  onProgress,
}: ScanOptions = {}) {
  const progress: ScanProgress = {
    pages: 0,
    messagesChecked: 0,
    documentsFound: 0,
    alreadyIndexed: 0,
    permanentlyDeleted: 0,
    teleDriveManaged: 0,
    eligible: 0,
  };
  const candidates: ChannelImportCandidate[] = [];
  let generatedFilenames = 0;
  const { phoneNumber, sessionString } = useAuthStore.getState();
  let client: ReturnType<typeof getClient> | undefined;
  let cancelled = false;

  try {
    if (!signal?.aborted) {
      const activeChannelId = await requireActiveChannel({ channelId, phoneNumber, sessionString });
      const scanClient = getClient();
      client = scanClient;
      const retryAt = retryDeadlines.get(scanClient);
      if (retryAt && retryAt > Date.now()) throw new ChannelImportRateLimitError(retryAt);

      logger.info("[channel import] scan started");
      const peer = await resolveChannelInputPeer(activeChannelId);
      if (!signal?.aborted) await requireActiveChannel({ channelId: activeChannelId, phoneNumber, sessionString });
      const indexedMessageIds = getIndexedMessageIds(activeChannelId);
      const deletedMessageIds = getDeletedMessageIds(activeChannelId);
      const pages = walkChannelHistory(async (offsetId) => {
        const page = await withTimeout(
          scanClient.getMessages(peer, { limit: 100, offsetId }),
          10_000,
          "channelImport.getMessages",
        );
        if (!signal?.aborted) await requireActiveChannel({ channelId: activeChannelId, phoneNumber, sessionString });
        return page;
      }, signal);

      for await (const page of pages) {
        for (const message of page) {
          if (message.media instanceof Api.MessageMediaDocument &&
              message.media.document instanceof Api.Document) {
            progress.documentsFound++;
            if (indexedMessageIds.has(message.id)) {
              progress.alreadyIndexed++;
              continue;
            }

            if (deletedMessageIds.has(message.id)) {
              progress.permanentlyDeleted++;
              continue;
            }

            // Index chunks and backup snapshots are text-only. Backup files
            // use the same upload captions as other TeleDrive-managed files.
            const caption = message.message?.trimStart() ?? "";
            if (caption.startsWith("teledrive_file:") || caption.startsWith("teledrive_file_part:")) {
              progress.teleDriveManaged++;
              continue;
            }

            const document = message.media.document;
            const originalFilename: unknown = message.file?.name;
            const filename = typeof originalFilename === "string" ? originalFilename.trim() : "";
            if (!filename) generatedFilenames++;

            const sizeBytes = document.size == null ? NaN : Number(document.size);
            const messageDate = message.date * 1000;
            candidates.push({
              channelId: activeChannelId,
              messageId: message.id,
              message,
              metadata: {
                filename: filename || `telegram-file-${message.id}`,
                sizeBytes: Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? sizeBytes : null,
                mimeType: document.mimeType?.trim() || "application/octet-stream",
                messageDate: Number.isSafeInteger(messageDate) && messageDate > 0 ? messageDate : null,
              },
            });
          }
        }
        progress.pages++;
        progress.messagesChecked += page.length;
        progress.eligible = candidates.length;
        logger.info("[channel import] page scanned", { ...progress });
        onProgress?.({ ...progress });
      }
    }
  } catch (error) {
    const waitSeconds = parseFloodWaitSeconds(error);
    if (client && waitSeconds !== null && Number.isFinite(waitSeconds)) {
      const retryAt = Math.max(
        retryDeadlines.get(client) ?? 0,
        Date.now() + Math.ceil(waitSeconds) * 1000,
      );
      retryDeadlines.set(client, retryAt);
      if (!signal?.aborted) {
        logger.warn("[channel import] scan rate-limited", { ...progress, waitSeconds });
        throw new ChannelImportRateLimitError(retryAt);
      }
    }

    cancelled = Boolean(signal?.aborted || error instanceof ChannelImportContextChangedError);
    if (!cancelled) {
      logger.warn("[channel import] scan incomplete", { ...progress });
      throw error;
    }
  }

  const status = signal?.aborted || cancelled ? "cancelled" : "complete";
  logger.info("[channel import] scan " + status, { ...progress });
  if (status === "complete") {
    logger.info("[channel import] candidates prepared", {
      count: candidates.length,
      generatedFilenames,
    });
  }
  return { status, progress, candidates: status === "complete" ? candidates : [] };
}
