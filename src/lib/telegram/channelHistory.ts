/** Walk Telegram history newest to oldest. */
export async function* walkChannelHistory<Message extends { id?: unknown }>(
  fetchPage: (offsetId: number) => Promise<readonly Message[]>,
  signal?: AbortSignal,
  allowPartial = false,
): AsyncGenerator<readonly Message[]> {
  let offsetId = 0;
  while (!signal?.aborted) {
    const page = await fetchPage(offsetId);
    if (signal?.aborted || page.length === 0) return;

    let oldestId = Infinity;
    for (const message of page) {
      const id = Number(message?.id);
      if (Number.isSafeInteger(id) && id > 0) oldestId = Math.min(oldestId, id);
    }
    if (!Number.isFinite(oldestId) || (offsetId > 0 && oldestId >= offsetId)) {
      if (allowPartial) return;
      throw new Error("Telegram history pagination did not advance");
    }

    yield page;
    offsetId = oldestId;
  }
}
