import bigInt from "big-integer";
import { Api } from "telegram";
import { beforeEach, expect, it, vi } from "vitest";
import type { TeleFile } from "../../types";
import { logger } from "../../logger";
import { queueChannelImport, revalidateChannelImport, scanExistingChannelFiles, toChannelImportFile } from "../channelImport";
import type { ChannelImportSaveUpdate, ChannelImportSelection } from "../channelImport";
import { getIndexQueue, type IndexWriteResult } from "../indexQueue";
import { dedupeByContentKey } from "../metadataStore";
import { recordDeletedMessages } from "../tombstones";

const { getMessages, getIndexedFiles, getStorageChannelId, getAuthState, getIndexLoadState, setFiles, enqueueSave } = vi.hoisted(() => ({
  getMessages: vi.fn(),
  setFiles: vi.fn<(files: TeleFile[]) => void>(),
  enqueueSave: vi.fn<(channelId: string, files: TeleFile[]) => Promise<void>>(),
  getIndexLoadState: vi.fn<() => "ready" | "loading" | "incomplete">(),
  getStorageChannelId: vi.fn<() => Promise<string>>(),
  getAuthState: vi.fn<() => { isAuthenticated: boolean; phoneNumber: string; sessionString: string }>(),
  getIndexedFiles: vi.fn<() => Pick<TeleFile, "channelId" | "messageId" | "segments">[]>(() => []),
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: { getState: getAuthState, subscribe: () => () => {} },
}));

vi.mock("@/stores/fileStore", () => ({
  useFileStore: {
    getState: () => ({ files: getIndexedFiles(), indexLoadState: getIndexLoadState(), setFiles }),
    subscribe: () => () => {},
  },
}));

vi.mock("../../telegram/channelManager", () => ({
  getStorageChannelId,
}));

vi.mock("../../telegram/client", () => {
  const client = { getMessages };
  return { getClient: () => client };
});

vi.mock("../indexQueue", async (importOriginal) => ({
  ...await importOriginal<typeof import("../indexQueue")>(),
  enqueueSave,
}));

vi.mock("../metadataStore", async (importOriginal) => ({
  ...await importOriginal<typeof import("../metadataStore")>(),
  resolveChannelInputPeer: async () => new Api.InputPeerSelf(),
  withTimeout: <T>(request: Promise<T>) => request,
}));

beforeEach(() => {
  getAuthState.mockReset().mockReturnValue({
    isAuthenticated: true,
    phoneNumber: "+10000000000",
    sessionString: "session-a",
  });
  getStorageChannelId.mockReset().mockResolvedValue("-100123");
  getIndexedFiles.mockReset().mockReturnValue([]);
  getIndexLoadState.mockReset().mockReturnValue("ready");
  getMessages.mockReset();
  setFiles.mockReset();
  enqueueSave.mockReset().mockResolvedValue(undefined);
});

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

it("completes with no candidates when the channel history is empty", async () => {
  getMessages.mockResolvedValue([]);

  const result = await scanExistingChannelFiles();

  expect(result.status).toBe("complete");
  expect(result.progress.eligible).toBe(0);
  expect(result.candidates).toEqual([]);
});

it("discards candidates and ignores an in-flight page when cancelled", async () => {
  const controller = new AbortController();
  const onProgress = vi.fn();
  getMessages.mockResolvedValueOnce([attachment(30)]);
  getMessages.mockImplementationOnce(async () => {
    controller.abort();
    return [attachment(20)];
  });

  const result = await scanExistingChannelFiles({ signal: controller.signal, onProgress });

  expect(result.status).toBe("cancelled");
  expect(result.candidates).toEqual([]);
  expect(onProgress).toHaveBeenCalledTimes(1);
  expect(getMessages).toHaveBeenCalledTimes(2);
});

it("starts a fresh scan from the first page after a request failure", async () => {
  getMessages
    .mockResolvedValueOnce([attachment(30)])
    .mockRejectedValueOnce(new Error("Network timeout"))
    .mockResolvedValueOnce([attachment(20)])
    .mockResolvedValueOnce([]);

  await expect(scanExistingChannelFiles()).rejects.toThrow("Network timeout");
  const retried = await scanExistingChannelFiles();

  expect(retried.candidates.map(({ messageId }) => messageId)).toEqual([20]);
  expect(getMessages.mock.calls.map(([, options]) => options.offsetId)).toEqual([0, 30, 0, 20]);
});

it("blocks retry requests until Telegram's rate-limit deadline", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  getMessages.mockRejectedValueOnce(new Error("FLOOD_WAIT_120")).mockResolvedValue([]);
  try {
    await expect(scanExistingChannelFiles()).rejects.toMatchObject({ retryAt: 130_000 });
    await expect(scanExistingChannelFiles()).rejects.toMatchObject({ retryAt: 130_000 });
    expect(getMessages).toHaveBeenCalledTimes(1);

    now.mockReturnValue(130_000);
    await expect(scanExistingChannelFiles()).resolves.toMatchObject({ status: "complete" });
    expect(getMessages).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});

it("drops partial results when the active channel changes", async () => {
  getStorageChannelId
    .mockResolvedValueOnce("-100123")
    .mockResolvedValueOnce("-100123")
    .mockResolvedValueOnce("-100123")
    .mockResolvedValue("-100999");
  getMessages.mockResolvedValueOnce([attachment(30)]).mockResolvedValueOnce([attachment(20)]);

  const result = await scanExistingChannelFiles({ channelId: "-100123" });

  expect(result.status).toBe("cancelled");
  expect(result.candidates).toEqual([]);
  expect(getMessages).toHaveBeenCalledTimes(2);
});

it("drops partial results when the account session changes even on the same channel", async () => {
  getMessages.mockResolvedValueOnce([attachment(30)]);
  getMessages.mockImplementationOnce(async () => {
    getAuthState.mockReturnValue({
      isAuthenticated: true,
      phoneNumber: "+10000000000",
      sessionString: "session-b",
    });
    return [attachment(20)];
  });

  const result = await scanExistingChannelFiles();

  expect(result.status).toBe("cancelled");
  expect(result.candidates).toEqual([]);
  expect(result.progress.eligible).toBe(1);
});

function importSelection(...messageIds: number[]): ChannelImportSelection {
  return {
    scope: { channelId: "-100123", phoneNumber: "+10000000000", sessionString: "session-a" },
    candidates: messageIds.map((messageId) => ({
      channelId: "-100123",
      messageId,
      message: attachment(messageId, "notes.txt"),
      metadata: {
        filename: "notes.txt",
        sizeBytes: 42,
        mimeType: "text/plain",
        messageDate: 1_700_000_000_000,
      },
    })),
  };
}

it("rechecks current indexed segments and tombstones while preserving same-name messages", async () => {
  const selection = importSelection(50, 40, 30, 20, 10, 10);
  getIndexedFiles.mockReturnValue([
    { channelId: "123", messageId: 50, segments: [{ messageId: 40, size: 42 }] },
    { channelId: "-100999", messageId: 20 },
  ]);
  const storage = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => storage.set(key, value));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem,
  });
  try {
    recordDeletedMessages("123", [30]);
    setItem.mockClear();

    const result = await revalidateChannelImport(selection);

    expect(result).toEqual({
      status: "ready",
      candidates: [selection.candidates[3], selection.candidates[4]],
    });
    expect(getMessages).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("returns empty when every preview entry has since been indexed", async () => {
  const selection = importSelection(10);
  getIndexedFiles.mockReturnValue([{ channelId: "-100123", messageId: 10 }]);

  await expect(revalidateChannelImport(selection)).resolves.toEqual({ status: "empty" });
});

it("rejects a changed channel, a changed session, and a mismatched candidate channel", async () => {
  const selection = importSelection(10);
  getStorageChannelId.mockResolvedValueOnce("-100999");
  await expect(revalidateChannelImport(selection)).resolves.toEqual({ status: "stale" });

  getAuthState.mockReturnValueOnce({
    isAuthenticated: true,
    phoneNumber: "+10000000000",
    sessionString: "session-b",
  });
  await expect(revalidateChannelImport(selection)).resolves.toEqual({ status: "stale" });

  const unrelatedCandidate = { ...selection.candidates[0], channelId: "-100999" };
  await expect(revalidateChannelImport({ ...selection, candidates: [unrelatedCandidate] }))
    .resolves.toEqual({ status: "stale" });
});

it("requires the normal writable-index gate", async () => {
  getIndexLoadState.mockReturnValue("incomplete");

  await expect(revalidateChannelImport(importSelection(10))).resolves.toEqual({ status: "index-not-ready" });
});

it("converts a candidate into a stable My Drive reference with its original metadata", () => {
  const candidate = importSelection(10).candidates[0];
  const file = toChannelImportFile(candidate);

  expect(file).toEqual({
    id: "telegram_import_-100123_10",
    channelId: "-100123",
    messageId: 10,
    name: "notes.txt",
    size: 42,
    mime: "text/plain",
    uploadedAt: 1_700_000_000_000,
    folderPath: "/",
    starred: false,
    trashed: false,
    archived: false,
  });
  expect(toChannelImportFile({ ...candidate, channelId: "123" })).toEqual(file);
  expect(toChannelImportFile({
    ...candidate,
    metadata: { ...candidate.metadata, sizeBytes: null, messageDate: null },
  })).toMatchObject({ size: 0, uploadedAt: 0 });
});

it("keeps a direct import distinct from a same-name recovered upload", () => {
  const [first, second] = importSelection(10, 20).candidates.map(toChannelImportFile);
  const recovered = { ...first, id: "recovered_30", messageId: 30 };

  expect(dedupeByContentKey([recovered, first, second])).toEqual([recovered, first, second]);

  const retried = { ...recovered, id: "upload-retry", messageId: 40 };
  expect(dedupeByContentKey([recovered, retried])).toEqual([retried]);
});

it("adds one batch optimistically and leaves existing files and folders intact", async () => {
  const alreadyIndexed = { ...toChannelImportFile(importSelection(30).candidates[0]), id: "existing-file" };
  const folder: TeleFile = {
    ...alreadyIndexed,
    id: "existing-folder",
    name: "Reports",
    mime: "inode/directory",
    messageId: 0,
  };
  const currentFiles = [alreadyIndexed, folder];
  getIndexedFiles.mockReturnValue(currentFiles);
  setFiles.mockImplementation((files) => { getIndexedFiles.mockReturnValue(files); });
  enqueueSave.mockReturnValue(new Promise(() => {}));

  const selection = importSelection(30, 20, 10);
  const results = await Promise.all([queueChannelImport(selection), queueChannelImport(selection)]);

  expect(results).toEqual([{ status: "queued", added: 2 }, { status: "empty" }]);
  const merged = [...currentFiles, ...selection.candidates.slice(1).map(toChannelImportFile)];
  expect(setFiles).toHaveBeenCalledExactlyOnceWith(merged);
  expect(enqueueSave).toHaveBeenCalledExactlyOnceWith("-100123", merged);
  expect(getMessages).not.toHaveBeenCalled();
});

it("leaves the file store and queue untouched after a stale scope, unwritable index, or cancellation", async () => {
  const selection = importSelection(10);
  getStorageChannelId.mockResolvedValueOnce("-100999");
  await expect(queueChannelImport(selection)).resolves.toEqual({ status: "stale" });

  getIndexLoadState.mockReturnValueOnce("loading");
  await expect(queueChannelImport(selection)).resolves.toEqual({ status: "index-not-ready" });

  const controller = new AbortController();
  getStorageChannelId.mockImplementationOnce(async () => {
    controller.abort();
    return "-100123";
  });
  await expect(queueChannelImport(selection, controller.signal)).resolves.toEqual({ status: "cancelled" });

  expect(setFiles).not.toHaveBeenCalled();
  expect(enqueueSave).not.toHaveBeenCalled();
});

it("reports completion only for a committed index containing every imported reference", async () => {
  const writes = new Set<(result: IndexWriteResult) => void>();
  const subscribe = vi.spyOn(getIndexQueue("-100123"), "subscribeToWrites").mockImplementation((listener) => {
    writes.add(listener);
    return () => { writes.delete(listener); };
  });
  try {
    const selection = importSelection(20, 10);
    const files = selection.candidates.map(toChannelImportFile);
    const updates = vi.fn<(update: ChannelImportSaveUpdate) => void>();

    await queueChannelImport(selection, undefined, updates);
    await enqueueSave.mock.results[0].value;
    expect(updates.mock.calls.map(([update]) => update.status)).toEqual(["queued"]);

    for (const listener of writes) listener({ status: "committed", files: [files[0], files[0]] });
    expect(updates).toHaveBeenCalledTimes(1);

    for (const listener of writes) listener({ status: "committed", files });
    expect(updates.mock.calls.map(([update]) => update.status)).toEqual(["queued", "committed"]);
    expect(writes.size).toBe(0);
  } finally {
    subscribe.mockRestore();
  }
});

it("retries a failed save with the current file list without reimporting", async () => {
  const writes = new Set<(result: IndexWriteResult) => void>();
  const subscribe = vi.spyOn(getIndexQueue("-100123"), "subscribeToWrites").mockImplementation((listener) => {
    writes.add(listener);
    return () => { writes.delete(listener); };
  });
  try {
    const selection = importSelection(10);
    const files = selection.candidates.map(toChannelImportFile);
    const updates = vi.fn<(update: ChannelImportSaveUpdate) => void>();
    setFiles.mockImplementation((next) => { getIndexedFiles.mockReturnValue(next); });
    enqueueSave.mockRejectedValueOnce(new Error("CHANNEL_PRIVATE"));

    await queueChannelImport(selection, undefined, updates);
    for (const listener of writes) listener({ status: "failed", files });
    const failure = updates.mock.lastCall?.[0];
    expect(failure?.status).toBe("failed");
    if (failure?.status !== "failed") throw new Error("Expected a retry action");

    const renamed = { ...files[0], name: "renamed.txt" };
    const newer = toChannelImportFile(importSelection(50).candidates[0]);
    const currentFiles = [renamed, newer];
    getIndexedFiles.mockReturnValue(currentFiles);
    await Promise.all([failure.retry(), failure.retry()]);

    expect(setFiles).toHaveBeenCalledExactlyOnceWith(files);
    expect(enqueueSave).toHaveBeenCalledTimes(2);
    expect(enqueueSave).toHaveBeenLastCalledWith("-100123", currentFiles);
    expect(getMessages).not.toHaveBeenCalled();

    for (const listener of writes) listener({ status: "committed", files: currentFiles });
    expect(updates.mock.calls.map(([update]) => update.status)).toEqual(["queued", "failed", "queued", "committed"]);
  } finally {
    subscribe.mockRestore();
  }
});
