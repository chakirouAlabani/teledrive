# Import existing Telegram channel files — Part 1

## Problem

TeleDrive can switch to an existing Telegram channel, but files uploaded directly through Telegram do not appear in the drive. The current [startup recovery scan](../src/lib/telegram/bootstrap.ts) checks recent messages and only recovers documents with a valid `teledrive_file:` caption.

## Import from Storage settings

Place **Import existing files** in **Settings → Storage**, beside **Restore missing files** and **Recalculate Storage**. It targets the active storage channel and is available without switching channels. The switch success toast confirms the switch.

## UI consistency

Match the outlined, rounded **Recalculate Storage** button in the [Storage actions row](../src/components/settings/StorageSection.tsx). Use the existing dialog, button, and progress components wherever they fit. Follow current Settings spacing, typography, and light and dark themes.

## Implementation steps

Work through the steps in order. At each checkpoint, review the diff, run the relevant checks, and record what passed and what remains open before moving on.

### 1. Add the Storage button and dialog shell

- **1.1** Add **Import existing files** beside **Restore missing files** in [Storage settings](../src/components/settings/StorageSection.tsx).
- **1.2** Open a shared dialog that identifies the active channel and offers **Scan channel** and **Cancel**. Capture the account and channel when the dialog opens and check that both are still active when the action is clicked.
- **1.3** Add the localized labels and wire keyboard focus and dismissal using the existing dialog. Keep **Scan channel** disabled until Step 2 is wired up.

#### Step 1 file map

| Substep | Edit or add | Read and reuse |
| --- | --- | --- |
| **1.1** Storage action | [`StorageSection.tsx`](../src/components/settings/StorageSection.tsx) contains the storage actions row. | Reuse the shared [Button](../src/components/ui/button.tsx) and the existing Recalculate Storage styling. |
| **1.2** Dialog shell | Add `src/components/settings/ImportExistingFilesDialog.tsx`. Keep the selected account and channel and dialog open state in `StorageSection.tsx` for this entry point. | [`src/components/ui/dialog.tsx`](../src/components/ui/dialog.tsx) for the dialog structure and shared interactions. [`src/pages/SettingsPage.tsx`](../src/pages/SettingsPage.tsx) shows how the Storage section is mounted. |
| **1.3** Copy and keyboard behavior | [`src/i18n/locales/en/settings.json`](../src/i18n/locales/en/settings.json) for the import labels. Follow the existing `src/i18n/locales/*/settings.json` pattern for translations. Make dialog-specific focus adjustments in `ImportExistingFilesDialog.tsx` if needed. | [`src/i18n/index.ts`](../src/i18n/index.ts) for locale loading and fallback. Use the shared dialog for focus trapping, Escape, and dismissal. Verify where focus returns after closing a dialog opened from the Storage action. |

**Review checkpoint.** In the desktop app, review the button beside **Restore missing files**, check the dialog’s keyboard focus and dismissal, and verify that a channel switch updates the target of the Storage action.

### 2. Scan channel history without writing to the drive

#### 2.1 Read the channel history

- **2.1.1** Extract newest-to-oldest pagination into [`channelHistory.ts`](../src/lib/telegram/channelHistory.ts). Advance the cursor to the oldest message ID on each page, check cancellation, and detect a stalled cursor. [`recovery.ts`](../src/lib/storage/recovery.ts) reuses the helper with its existing time and message limits and document filter.
- **2.1.2** Add the read-only scanner in [`channelImport.ts`](../src/lib/storage/channelImport.ts). Reuse the signed-in Telegram client, active channel lookup, peer resolution, and page timeout. Scan through the end of history and log pages, messages checked, and document attachments found.
- **2.1.3** Verify pagination across multiple pages, cancellation, and stall detection. The recovery suite checks the existing recovery flow after the extraction.
- **2.1.4** Connect the scanner to **Import existing files** in **Settings → Storage** for development testing. The button initially started the scan directly. Step 2.4 moved the start action into the dialog as **Scan channel**.

**Review result.** A live development scan completed with 168 messages across two pages and 40 document attachments before eligibility filtering was added.

#### 2.2 Extract candidate metadata

- **2.2.1** Define `ChannelImportCandidate` with the source channel ID, message ID, original Telegram message, and metadata. Log the number of candidates prepared.
- **2.2.2** Read the filename through GramJS's file accessor, plus the document size in bytes, MIME type, and message date. Convert the date to milliseconds to match the drive index.
- **2.2.3** Use `telegram-file-<messageId>` for a missing or blank filename and `application/octet-stream` for a missing MIME type. Keep unknown sizes and dates as `null` and preserve zero-byte sizes. Log how many filenames were generated.
- **2.2.4** Return the prepared candidates with the scan status and progress from [`channelImport.ts`](../src/lib/storage/channelImport.ts). Console summaries use counts.
- **2.2.5** Verify that named files keep their names, unnamed files get a stable fallback on repeat scans, and same-name files with different message IDs remain separate. [Candidate tests](../src/lib/storage/__tests__/channelImport.test.ts)

#### 2.3 Filter eligible files

- **2.3.1** Skip attachments already in the active channel's drive index. Normalize legacy channel IDs and reuse [`getFileMessageIds()`](../src/lib/files/segmentHelpers.ts) to include split-file segments. Matching uses the channel and message IDs.
- **2.3.2** Skip message IDs marked permanently deleted on this device using the existing [deletion tombstones](../src/lib/storage/tombstones.ts).
- **2.3.3** Skip TeleDrive-tagged uploads and split parts, including backup uploads. Text-only index and backup snapshot messages are excluded by the document check. Ordinary Telegram documents can qualify even if they predate the current index. Native Telegram photos remain outside the scope of this pass.
- **2.3.4** Log total documents, already-indexed attachments, permanent deletions, TeleDrive-managed attachments, and eligible candidates. Verify that each skipped attachment counts once in a mixed-history fixture. [Eligibility tests](../src/lib/storage/__tests__/channelImport.test.ts)

#### 2.4 Handle scan outcomes

- **2.4.1** Open the shared [import dialog](../src/components/settings/ImportExistingFilesDialog.tsx) from Storage. Start the scan on **Scan channel**, show progress, and display **No new files found** when a completed scan has no eligible candidates.
- **2.4.2** Cancel from the dialog or by closing it. Stop requesting further pages, ignore any in-flight response that arrives after cancellation, and discard partial candidates.
- **2.4.3** Show a retry option after a failed request or timeout. Each retry starts at the first page with fresh results.
- **2.4.4** Reuse the [Telegram rate-limit parser](../src/lib/telegram/rateLimit.ts). When the scanner receives a wait duration, show the retry time and block scan requests until that deadline.
- **2.4.5** Cancel or discard results when the active channel or account session changes. Hold completed results in the dialog for Step 3. The scan leaves the drive index untouched.

**Review result.** TypeScript and 28 tests across the [scanner](../src/lib/storage/__tests__/channelImport.test.ts), [recovery](../src/lib/storage/__tests__/recovery.test.ts), and [deletion tombstones](../src/lib/__tests__/deletionTombstones.test.ts) passed. Scanner tests simulate Telegram responses for empty history, cancellation, a fresh retry, a rate limit, and channel and account changes. Desktop verification of the new dialog, including focus and dismissal, is still pending.

### 3. Let the user review and confirm

- **3.1** Show the eligible file count and preview the scan results.
  - **3.1.1** Review existing UI and formatters. Use [`FileIcon`](../src/components/files/FileIcon.tsx) with the candidate filename and MIME type. Follow the compact row styling in [`BackupVersionList.tsx`](../src/components/files/BackupVersionList.tsx) and the height-limited scroll region in [`RecoveryDialog.tsx`](../src/components/settings/RecoveryDialog.tsx) so the dialog controls stay visible.
  - For size and date formatting, extract the existing `formatFileSize` and `formatFullDate` implementations from [`FileBrowser.tsx`](../src/components/files/FileBrowser.tsx) into a lightweight shared module when the rows are built. Preserve the FileBrowser exports and behavior. In the import rows, show `0 B` for a known zero-byte file and `—` for unknown metadata. Use the active UI locale and show the full date, including the year.
  - **3.1.2** Show a completed scan's eligible candidate count as a result heading in the [import dialog](../src/components/settings/ImportExistingFilesDialog.tsx). Show **No new files found** when the count is zero. Keep both results in the dialog's live status region.
  - **3.1.3** Render eligible candidates as read-only rows with their file icon, filename, size, and message date. Use the source channel and message ID as the row key. Share the [file formatters](../src/lib/files/fileFormatting.ts) with the drive browser and keep the list in a bounded scroll area.
  - **3.1.4** Keep unknown sizes and dates visible as **—** and show known zero-byte sizes as **0 B**. Wrap long filenames inside the row. Give the result list the flexible row in the dialog so it shrinks and scrolls while the footer stays visible.
  - **3.1.5** Verify the dialog in desktop WebKit with a 40-file fixture at 1200 × 800 and 360 × 340. The count matches the rows, duplicate names stay separate, fallback names display, and the list scrolls without horizontal overflow or hiding **Close**. An empty fixture shows **No new files found**. These checks use simulated scan results. A signed-in desktop check against Telegram remains part of the end-to-end verification in Step 5.
- **3.2** Explain where the files will appear.
  - **3.2.1** Show **These files will appear in My Drive.** below the file preview when a completed scan has eligible files.
  - **3.2.2** Use the existing Settings translation namespace and dialog styling. Keep the note outside the file list's scroll area.
  - **3.2.3** Verify the populated preview shows the note and the empty, cancelled, and failed states omit it. Step 4 handles adding the references to the My Drive root (`folderPath: "/"`).
- **3.3** Reuse the dialog footer for **Import files** and **Cancel**.
  - **3.3.1** Show **Import files** and **Cancel** in the shared dialog footer once the preview contains eligible files.
  - **3.3.2** Gate confirmation on a completed scan for the current account and channel and a writable index. Reuse the [index readiness check](../src/lib/telegram/indexReadiness.ts) when the user confirms. Explain when the index is waiting or import is unavailable. Discard stale previews and prompt the user to scan again.
  - **3.3.3** Pass the scanned account, channel, and candidates through the dialog's confirmation callback. Step 4.3 supplies the save handler and enables confirmation when the index is ready.
  - **3.3.4** Verify populated, empty, and stale previews, index readiness, and dismissal. Cancel, Escape, and closing discard the preview.

**Review checkpoint.** Verify that the dialog explains where the files will appear, confirmation is enabled only for a usable result, and cancelling leaves the drive untouched.

### 4. Add the missing references through the existing index flow

- **4.1** Revalidate the selection without writing to the drive. Implemented in [`revalidateChannelImport()`](../src/lib/storage/channelImport.ts).
  - **4.1.1** Recheck the signed-in account session, active channel, and [index readiness](../src/lib/telegram/indexReadiness.ts). Reject a preview that includes candidates from another channel.
  - **4.1.2** Read the latest [file store](../src/stores/fileStore.ts) and [deletion tombstones](../src/lib/storage/tombstones.ts). Reuse the scanner's channel and message ID lookup, including split-file segments and legacy channel IDs.
  - **4.1.3** Remove candidates already indexed or permanently deleted since the scan. Drop repeat references by message ID and keep distinct messages with the same filename.
  - **4.1.4** Return `ready` with the remaining candidates, or report `empty`, `stale`, or `index-not-ready`. Step 4.2 can convert a ready result to `TeleFile` entries. The confirmation callback reuses this check when preparing the save.
  - **4.1.5** Verify current-index changes, tombstones, duplicate references, same-name files, stale account or channel state, and index readiness in the [scanner tests](../src/lib/storage/__tests__/channelImport.test.ts). TypeScript and 32 tests across the scanner, recovery, and deletion-tombstone suites passed.
- **4.2** Map revalidated candidates to ordinary [`TeleFile` entries](../src/lib/types.ts).
  - **4.2.1** Generate a stable `telegram_import_` ID from the canonical channel ID and message ID in [`toChannelImportFile()`](../src/lib/storage/channelImport.ts).
  - **4.2.2** Put each reference at the My Drive root (`/`). Preserve its scanned filename, MIME type, size, and message date, and use `0` where a required numeric field is unknown. New entries start unstarred, untrashed, and unarchived. Mapping leaves the catalog and attachment unchanged.
  - **4.2.3** Keep distinct imported messages out of the existing [upload-retry deduplication heuristic](../src/lib/storage/metadataStore.ts). The normal message-ID check still removes repeated references.
  - **4.2.4** Verify the stable ID, metadata and fallbacks, and survival of same-name imported and recovered entries. Existing retry deduplication still applies to regular uploads. TypeScript and 45 focused tests passed.
- **4.3** Add the missing entries in one batch through the existing index flow.
  - **4.3.1** Connect the dialog's **Import files** callback to [`queueChannelImport()`](../src/lib/storage/channelImport.ts). Recheck the account and channel, writable index, existing IDs, and deletion tombstones. Show **No new files to import** if all candidates were excluded since the scan.
  - **4.3.2** Map the eligible candidates to `TeleFile` entries, append them to the latest file-store snapshot, and update the file store once. Keep existing entries and folders. The established [IndexedDB snapshot cache](../src/lib/storage/localIndexCache.ts) sees the same updated list.
  - **4.3.3** Call the normal [per-channel index queue](../src/lib/storage/indexQueue.ts) once. Reuse its pending-write tracking and cross-device sync. The dialog reports that the save was queued. Step 4.4 distinguishes a committed save from retries or a terminal failure.
  - **4.3.4** Verify that concurrent confirmation adds only one batch, existing entries remain, and stale selection, cancellation during validation, and index readiness prevent writes. The dev-only restriction was removed after confirmation and saving were wired up. A connected storage channel is required. If its index is incomplete, the dialog offers the existing index-discovery retry before confirmation.
- **4.4** Report the outcome of the Telegram index save.
  - **4.4.1** Show how many references were added to My Drive and that the index save was queued. Reuse the existing saving and retry countdown indicators.
  - **4.4.2** Listen for actual write results from the [per-channel queue](../src/lib/storage/indexQueue.ts). Show **Import complete** only when a committed snapshot contains every reference in the import batch, including when the queue combines multiple saves.
  - **4.4.3** If the save fails, explain that the files were added to My Drive and offer **Retry save**. Retry the current channel catalog through the normal queue. Recheck the account, channel, and writable index, and preserve changes made since import.
  - **4.4.4** Verify coalesced saves, failed writes, and retry. Check that unrelated or partial commits do not cause a success notification, and retry does not scan the channel or add references again. [Queue tests](../src/lib/storage/__tests__/indexQueueDurability.test.ts) · [Import tests](../src/lib/storage/__tests__/channelImport.test.ts)

**Review checkpoint.** Verify a single batch uses the normal queue, leaves the existing catalog intact, and avoids transferring file bytes. Cover entries indexed or deleted during the scan, same-name files, pending saves, terminal failures, and stale account or channel state.

### 5. Verify the reconstructed catalog in the desktop app

- **5.1** Use a signed-in test channel with older Telegram attachments, a file already indexed by TeleDrive, and a virtual folder. Start from **Settings → Storage → Import existing files**. Verify that confirming adds the missing files to **My Drive** and preserves the existing file and folder.
- **5.2** Rescan and verify that previously imported message IDs are skipped. Preview and download an imported entry through the normal drive controls. Verify that the original Telegram attachment and caption remain unchanged.
- **5.3** Verify the files remain visible after restarting. Use a fresh test profile or second device to verify the channel index restores the entries independently of the original IndexedDB cache.
- **5.4** Run targeted tests for eligibility, additive merge, readiness, queued and failed saves, and duplicate filenames. Run TypeScript and the production build. Record the signed-in desktop results and open issues.

**Verification results.** The signed-in desktop import and follow-up file checks in **5.1–5.2** passed. The production frontend build passed with `npm run build`, and `npm test` passed all 451 tests across 71 test files. Restart and fresh-profile or second-device verification in **5.3** have yet to be confirmed.

[Part 2 — Import from the active storage channel](import-existing-channel-files-part-2.md)
