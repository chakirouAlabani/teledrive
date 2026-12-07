import { Api } from "telegram";
import { useAuthStore } from "@/stores/authStore";
import { logger } from "../logger";
import { getStorageChannelId } from "../telegram/channelManager";
import { walkChannelHistory } from "../telegram/channelHistory";
import { getClient } from "../telegram/client";
import { resolveChannelInputPeer, withTimeout } from "./metadataStore";

export interface ChannelImportCandidate {
  channelId: string;
  messageId: number;
  message: Api.Message;
  metadata: {
    filename: string | null;
    sizeBytes: number | null;
    mimeType: string | null;
    /** Unix timestamp in milliseconds, matching the drive index. */
    messageDate: number | null;
  };
}

interface ScanProgress {
  pages: number;
  messagesChecked: number;
  documentsFound: number;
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
  const progress: ScanProgress = { pages: 0, messagesChecked: 0, documentsFound: 0 };
  const candidates: ChannelImportCandidate[] = [];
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
            const document = message.media.document;
            const filename: unknown = message.file?.name;
            const sizeBytes = Number(document.size);
            const messageDate = message.date * 1000;
            candidates.push({
              channelId: activeChannelId,
              messageId: message.id,
              message,
              metadata: {
                filename: typeof filename === "string" ? filename.trim() || null : null,
                sizeBytes: Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? sizeBytes : null,
                mimeType: document.mimeType?.trim() || null,
                messageDate: Number.isSafeInteger(messageDate) && messageDate > 0 ? messageDate : null,
              },
            });
          }
        }
        progress.pages++;
        progress.messagesChecked += page.length;
        progress.documentsFound = candidates.length;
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
      missingFilename: candidates.filter(({ metadata }) => metadata.filename === null).length,
    });
  }
  return { status, progress, candidates };
}
