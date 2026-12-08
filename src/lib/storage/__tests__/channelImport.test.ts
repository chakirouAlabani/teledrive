import bigInt from "big-integer";
import { Api } from "telegram";
import { expect, it, vi } from "vitest";
import type { TeleFile } from "../../types";
import { logger } from "../../logger";
import { scanExistingChannelFiles } from "../channelImport";
import { recordDeletedMessages } from "../tombstones";

const { getMessages, getIndexedFiles } = vi.hoisted(() => ({
  getMessages: vi.fn(),
  getIndexedFiles: vi.fn<() => Pick<TeleFile, "channelId" | "messageId" | "segments">[]>(() => []),
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: { getState: () => ({ isAuthenticated: true, phoneNumber: "+10000000000" }) },
}));

vi.mock("@/stores/fileStore", () => ({
  useFileStore: { getState: () => ({ files: getIndexedFiles() }) },
}));

vi.mock("../../telegram/channelManager", () => ({
  getStorageChannelId: async () => "-100123",
}));

vi.mock("../../telegram/client", () => ({
  getClient: () => ({ getMessages }),
}));

vi.mock("../metadataStore", () => ({
  resolveChannelInputPeer: async () => new Api.InputPeerSelf(),
  withTimeout: <T>(request: Promise<T>) => request,
}));

function attachment(messageId: number, filename?: string, caption = "") {
  return new Api.Message({
    id: messageId,
    date: 1_700_000_000,
    message: caption,
    media: new Api.MessageMediaDocument({
      document: new Api.Document({
        id: bigInt(messageId),
        accessHash: bigInt.one,
        fileReference: Buffer.alloc(0),
        date: 1_700_000_000,
        mimeType: filename ? "text/plain" : "",
        size: bigInt(filename ? 42 : 0),
        dcId: 2,
        attributes: filename ? [new Api.DocumentAttributeFilename({ fileName: filename })] : [],
      }),
    }),
  });
}

it("returns metadata for named, unnamed, and same-name attachments across pages", async () => {
  const newest = attachment(30, "notes.txt");
  const unnamed = attachment(20);
  const oldest = attachment(10, "notes.txt");
  getMessages.mockImplementation(async (_peer, { offsetId }) => {
    if (offsetId === 0) return [newest, unnamed];
    if (offsetId === 20) return [oldest];
    return [];
  });

  const log = vi.spyOn(logger, "info").mockImplementation(() => {});
  try {
    const { status, progress, candidates } = await scanExistingChannelFiles();
    expect(status).toBe("complete");
    expect(progress).toEqual({
      pages: 2, messagesChecked: 3, documentsFound: 3, alreadyIndexed: 0,
      permanentlyDeleted: 0, teleDriveManaged: 0, eligible: 3,
    });
    expect(candidates.map(({ channelId, messageId, metadata }) => ({
      channelId, messageId, ...metadata,
    }))).toEqual([
      { channelId: "-100123", messageId: 30, filename: "notes.txt", sizeBytes: 42, mimeType: "text/plain", messageDate: 1_700_000_000_000 },
      { channelId: "-100123", messageId: 20, filename: "telegram-file-20", sizeBytes: 0, mimeType: "application/octet-stream", messageDate: 1_700_000_000_000 },
      { channelId: "-100123", messageId: 10, filename: "notes.txt", sizeBytes: 42, mimeType: "text/plain", messageDate: 1_700_000_000_000 },
    ]);
    expect(log).toHaveBeenCalledWith("[channel import] candidates prepared", {
      count: 3,
      generatedFilenames: 1,
    });

    const repeatedScan = await scanExistingChannelFiles();
    expect(repeatedScan.candidates[1]?.metadata.filename).toBe("telegram-file-20");
  } finally {
    log.mockRestore();
  }
});

it("skips indexed messages and split-file segments only in the active channel", async () => {
  getIndexedFiles.mockReturnValueOnce([
    { channelId: "123", messageId: 50 },
    {
      channelId: "-100123",
      messageId: 40,
      segments: [
        { messageId: 40, size: 42 },
        { messageId: 30, size: 42 },
      ],
    },
    { channelId: "-100999", messageId: 20 },
  ]);
  getMessages.mockImplementation(async (_peer, { offsetId }) =>
    offsetId === 0 ? [
      attachment(50, "notes.txt"),
      attachment(40, "part-1"),
      attachment(30, "part-2"),
      attachment(20, "other-channel-id.txt"),
      attachment(10, "notes.txt"),
    ] : [],
  );

  const { progress, candidates } = await scanExistingChannelFiles();

  expect(progress).toEqual({
    pages: 1, messagesChecked: 5, documentsFound: 5, alreadyIndexed: 3,
    permanentlyDeleted: 0, teleDriveManaged: 0, eligible: 2,
  });
  expect(candidates.map(({ messageId, metadata }) => [messageId, metadata.filename])).toEqual([
    [20, "other-channel-id.txt"],
    [10, "notes.txt"],
  ]);
});

it("counts skip reasons and keeps ordinary documents older than the index", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const log = vi.spyOn(logger, "info").mockImplementation(() => {});

  try {
    getIndexedFiles.mockReturnValueOnce([{ channelId: "-100123", messageId: 60 }]);
    recordDeletedMessages("123", [50]);
    recordDeletedMessages("-100999", [20]);

    getMessages.mockImplementation(async (_peer, { offsetId }) => {
      if (offsetId !== 0) return [];
      return [
        new Api.Message({ id: 80, message: '{"teledrive_index":true}' }),
        new Api.Message({ id: 70, message: 'teledrive_snapshot_v1\n{}' }),
        attachment(60, "indexed.txt", 'teledrive_file:{"folder":"/"}'),
        attachment(50, "deleted.txt", 'teledrive_file:{"folder":"/"}'),
        attachment(40, "backup.txt", 'teledrive_file:{"folder":"/Backups"}'),
        attachment(30, "part-2", 'teledrive_file_part:{"folder":"/","seg":1,"totalSegs":2}'),
        attachment(20, "older.txt", "Notes mentioning teledrive_file: as plain text"),
      ];
    });

    const { status, progress, candidates } = await scanExistingChannelFiles();

    expect(status).toBe("complete");
    expect(progress).toEqual({
      pages: 1,
      messagesChecked: 7,
      documentsFound: 5,
      alreadyIndexed: 1,
      permanentlyDeleted: 1,
      teleDriveManaged: 2,
      eligible: 1,
    });
    expect(candidates.map(({ messageId }) => messageId)).toEqual([20]);
    expect(log).toHaveBeenCalledWith("[channel import] scan complete", progress);
  } finally {
    log.mockRestore();
    vi.unstubAllGlobals();
  }
});
