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

- **2.1** Start the scan only when the user clicks **Scan channel**. Page through the selected channel's full history, including messages older than the current index, and show the number of messages checked and files found.
- **2.2** Accept document attachments, including video and audio sent as files. Read the filename, MIME type, size, and message date from Telegram metadata. Supply a stable filename when one is missing.
- **2.3** Skip existing TeleDrive control and upload records, indexed messages, and messages covered by deletion tombstones. Leave native Telegram photos for a follow-up once preview and download support is verified.
- **2.4** Handle empty results, cancellation, Telegram rate limits, and retry. Stop work on account or channel changes. Keep the scan read-only and hold its results until the user confirms.

**Review checkpoint.** Use fixtures spanning multiple pages and verify that an older eligible file is discovered, ignored records stay out, retry produces no duplicate candidates, and cancel or a channel change leaves the drive index untouched.

### 3. Let the user review and confirm

- **3.1** Show the eligible file count and preview the scan results.
- **3.2** Reuse the existing destination folder picker if it fits. Default to **Imported from Telegram** and create the folder only during a confirmed import if it is missing. Telegram uploads carry no TeleDrive folder metadata, so they start together in the selected destination.
- **3.3** Provide **Import files** and **Cancel** actions. Keep confirmation unavailable when there are no eligible files or when the scan belongs to a stale channel.

**Review checkpoint.** Walk through empty, successful, cancelled, and failed scans in the dialog. Confirm that the count and folder choice are clear and that backing out changes nothing in the drive.

### 4. Save entries through the existing index queue

- **4.1** Revalidate the active account, channel, and index readiness at confirmation. Merge against the latest index so concurrent changes, existing entries, and deletions are preserved.
- **4.2** Reference the original channel and message IDs. Preserve separate files with the same filename. Leave the original Telegram messages in place and avoid downloading or re-uploading their contents.
- **4.3** Use the existing index queue for durability and cross-device sync. Distinguish queued or retrying work from a completed save.
- **4.4** Make repeated confirmation and retries safe by deduplicating by channel and message ID.

**Review checkpoint.** Verify duplicate filenames, re-running the scan, index save retries, permanent deletions, and a channel switch during import. Confirm that a failed save never appears as a completed import.

### 5. Verify the complete flow

- **5.1** Use a test channel with older files uploaded directly in Telegram and at least one file already indexed by TeleDrive. Switch to it, use the Storage action, review the scan, and import the eligible files.
- **5.2** Confirm that imported entries remain visible, previewable, and downloadable after restart and that another client sees them after sync. Check that the original messages remain in the channel.
- **5.3** Run the relevant automated tests and the production build. Record the manual results and open issues before moving to Part 2.

[Part 2 — Import from the active storage channel](import-existing-channel-files-part-2.md)
