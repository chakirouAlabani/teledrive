import { Api } from "telegram";
import { useAuthStore } from "@/stores/authStore";
import { useFileStore } from "@/stores/fileStore";
import { getFileMessageIds } from "../files/segmentHelpers";
import { logger } from "../logger";
import { getStorageChannelId } from "../telegram/channelManager";
import { walkChannelHistory } from "../telegram/channelHistory";
import { getClient } from "../telegram/client";
import { canonicalChannelId } from "../telegram/peerId";
import { resolveChannelInputPeer, withTimeout } from "./metadataStore";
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

interface ScanProgress {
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
  const { phoneNumber } = useAuthStore.getState();

  async function requireActiveChannel(expectedChannelId?: string) {
    const activeChannelId = await getStorageChannelId(phoneNumber);
    const auth = useAuthStore.getState();
    if (!auth.isAuthenticated || auth.phoneNumber !== phoneNumber ||
        !activeChannelId || (expectedChannelId && activeChannelId !== expectedChannelId)) {
      throw new Error("The storage account or channel is no longer active");
    }
    return activeChannelId;
  }

  try {
    if (!signal?.aborted) {
      const activeChannelId = await requireActiveChannel(channelId);
      const client = getClient();
      const peer = await resolveChannelInputPeer(activeChannelId);
      const indexedMessageIds = new Set(
        useFileStore.getState().files
          .filter((file) => file.channelId && canonicalChannelId(file.channelId) === activeChannelId)
          .flatMap(getFileMessageIds),
      );
      const deletedMessageIds = getDeletedMessageIds(activeChannelId);
      const pages = walkChannelHistory(async (offsetId) => {
        const page = await withTimeout(
          client.getMessages(peer, { limit: 100, offsetId }),
          10_000,
          "channelImport.getMessages",
        );
        if (!signal?.aborted) await requireActiveChannel(activeChannelId);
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
    if (!signal?.aborted) {
      logger.warn("[channel import] scan incomplete", { ...progress });
      throw error;
    }
  }

  const status = signal?.aborted ? "cancelled" : "complete";
  logger.info("[channel import] scan " + status, { ...progress });
  if (status === "complete") {
    logger.info("[channel import] candidates prepared", {
      count: candidates.length,
      generatedFilenames,
    });
  }
  return { status, progress, candidates };
}
