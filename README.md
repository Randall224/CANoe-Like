# CANoe Like

English | [简体中文](README.zh-CN.md)

Analyze CAN traffic in your browser: load DBC or SYM databases and ASC, TRC or LOG traces, replay frames at their original timestamps, inspect signals with cursors and plots, or connect to a real CAN bus for monitoring and transmission.

The frontend is dependency-free HTML, CSS, JavaScript and Canvas. No build step is required. Open `index.html` directly or use the hosted version at **https://canoe-like.pages.dev/** (Cloudflare Pages). A local Python bridge is required to access physical CAN hardware.

## Interface language

Use the language selector (English / 简体中文) in the title bar to switch between English and Simplified Chinese. The initial choice follows the browser language; subsequent visits remember the user's choice where browser storage is available. Changing the interface language does not change the current CAN session, recording, playback, or transmission settings. Imported message names, signal names, units, enumerations, comments, file names and frame bytes remain unchanged. The page translates known bridge errors. Terminal diagnostics use English. Paths, operating-system messages and third-party driver details retain their original text. If detection fails, retry or enter a channel manually.

## Quick start

```bash
# Option 1: open index.html directly (offline functions also work over file://).

# Option 2: run a local static server to avoid browser-specific file:// restrictions.
python -m http.server 8080 --bind 127.0.0.1
# Open http://127.0.0.1:8080/

# Option 3: use the hosted page without downloading the repository.
# https://canoe-like.pages.dev/
```

The workspace starts **empty**; it does not automatically load sample data.

1. Select **Import DBC/SYM** and open a database file, such as `xxx.dbc`.
2. Select **Import data** and open a trace, such as `xxx.asc`.
3. Expand a message in the left pane; select signals to create cards in the middle pane and plot them in the same order. Signals can also be added or removed after importing a conventional trace.
4. Select **Playback** in the persistent toolbar, then click **Play**, or choose **All data** in the speed menu to inspect the entire trace.
5. Use **Receive** and **Transmit** in the title bar to open those views. To access a physical bus, run `CANoe-Like.bat` and select **Bus**.

**Help → Sample data** loads a built-in example (1 DBC message, 4 signals and 1,501 frames). **Help → User guide** opens a searchable nine-chapter manual; drag its title bar to move it and use its chapter list or keyword search to navigate. For recording from the local page, see [Session recording](SESSION_ASC.md). The first launch of the BAT creates a CANoe Like shortcut with an icon in the same directory.

No customer databases or traces are included in the repository. Supply your own.

---

## Workspace

```text
┌──────────────────────────────────────────────────────────────────┐
│ CANoe Like · Graphics / Receive / Transmit · DBC / Data             │
│ Import DBC/SYM · Import data · Bus · Layout · Language · Help      │
├──────────────────────────────────────────────────────────────────┤
│ Playback / Recording · task controls and status                    │
├─────────────────┬─────────────────┬──────────────────────────────┤
│ All messages    │ Selected signals│ Graphics · □ / —              │
│ (database)      │ (signal cards)  │ Cursor / zoom / full screen   │
│                 │                 │ Canvas plot                  │
│                 │                 ├──────────────────────────────┤
│                 │                 │ Receive       │ Transmit     │
└─────────────────┴─────────────────┴──────────────────────────────┘
```

Drag dividers to resize the panes. The two left panes initially use 300 px each, and adapt to database/message/signal content after import. Dragging an individual pane manually fixes its width until reset; the other can still adapt.

The persistent toolbar below the title bar switches to Recording on connection and to Playback on importing a trace or disconnecting. Manually changing modes affects only the displayed controls; clicking the adjacent task status returns to the active task. A normal disconnect preserves up to the latest 300,000 cached frames for replay even without explicit recording. Reloading the page clears the cache.

Cursor, zoom and full-screen controls belong to Graphics and only appear when that view is open. Deselecting all three right-side views hides the third pane, leaving the message and signal panes and the persistent toolbar. Select Graphics again to restore it.

### Right-side views

| View | Content |
|---|---|
| **Graphics** | Cursor, zoom and full-screen toolbar; Canvas plot; time/status line. |
| **Receive** | Time, channel, direction, ID, database message name and raw bytes. For a defined ID, click the row's `+` to expand decoded signal names and values, e.g. `SON_FuelLevel_D = OFF (0)`; click `−` to collapse. Clicking the rest of the row does not expand it. Undefined IDs have no expansion control. |
| **Transmit** | Enable, CAN channel, ID (hex or decimal; write `0x123x` for a low-ID extended frame), database name, Data and cycle in ms. Add or remove rows, send once or periodically. For a defined ID, expand the row to edit signals; enumeration names are selectable. Editing signals updates Data, and editing Data refreshes signals. |

Receive has two display modes (except when Signal Filter is active):

- **By ID** (default): one row per ID; new frames update that row, including expanded signal values.
- **Frame by frame** (clear By ID): display frames in time order, retaining the latest 2,000 by default. Set the capacity from 100 to 10,000. Frames are appended incrementally.

Click the ID or Name header to cycle through ascending, descending and original order; only one sort column is active. Names use natural ordering (Frame2 before Frame10); unknown names appear last. Sorting applies offline/live and in both display modes. It changes only display order, not incoming frames, recording, or frame eviction order; ties retain original order. Automatic scroll-to-end is suspended during sorting. Signal Filter lists do not support column sorting.

After a trace is imported, Receive initially displays the whole trace. Starting playback from the beginning resumes playback-position following and rebuilds the displayed history as the trace advances. Hovering over a frame-by-frame list suspends automatic rebuilding so expanded rows are not displaced.

Receive and Transmit have A− / Auto / A+ font controls. Auto adapts to window width. After manually adjusting size, Auto is highlighted; click it to restore automatic sizing. Row height and column widths adapt to font size.

### Signal Filter

Drag the right edge of the time or channel header to resize its column; double-click the edge to restore the default.

Select **Filter** in Receive to display selected signal values during live monitoring or offline replay. This changes **only Receive**, not plots, signal cards, bookmarks or ASC exports.

- Drag the filter window's title bar to move it, or its bottom-right corner to resize. Messages are initially collapsed. Expand a message to view signals and database comments. Hover over a signal to inspect length, start bit, byte order, factor/offset and range.
- Search by ID, message or signal name. Matching signals open their message and are highlighted. Use `×` to clear.
- Select signals, enter a profile name and enable the filter. Receive displays one row per signal as time, channel, and signal = value (e.g. `SON_FuelLevel_D = OFF (0)`). Clicking time still locates the plot; the Time and Channel columns are resizable.
- Save multiple profiles. The profile menu switches and activates profiles; its `×` removes a profile. New clears selections for a new profile; overwrite/save replaces the selected profile with the current selections and name.
- Disable the filter using its disable control or the `×` beside Filter. Existing profiles remain. Profiles are scoped to the browser tab, survive reload, and are cleared when that tab is closed.

Additional layout and view behavior:

- Title-bar view toggles select and deselect views. Only Graphics is selected initially. Deselecting removes the view, including its sidebar label. Deselecting all three collapses the entire third pane.
- **Layout** offers Graphics above side-by-side Receive/Transmit, three vertically stacked views, or Graphics left with Receive/Transmit stacked. Drag dividers to change proportions; double-click to reset an individual divider. Preferences are retained where browser storage permits. Reset restores the default layout and ratios. Narrow windows (≤1,000 px) default to one view at a time unless a layout is explicitly selected.
- Each selected view can maximize to fill the right pane or minimize into its narrow right sidebar. Click a tab to restore.
- Transmit controls are disabled when the bus is disconnected.
- Expanded decoded signals align with the Name column in both Receive and Transmit. Transmit values remain editable.

### Imported files

The DBC and Data chips in the title bar open their respective file lists. The active file is marked with a dot. Selecting another database rebuilds the message list; selecting another trace reloads the time axis and clears cursors. Use `×` to remove an entry. Removing the active file activates a remaining entry, or returns to an empty workspace when none remain. Importing a file with the same name replaces the existing entry.

### All messages

The left pane is database-driven rather than a frame history. Rows show ID, name, DLC and signal count.

- Expand with `▸` to show all signal names and their database comments. The name column fits the longest currently expanded signal name, aligns comments, and truncates overly long names with an ellipsis.
- Drag the gray divider between names and comments to change the width; double-click to restore auto sizing. The divider is segmented at message boundaries and leaves at least 60 px for comments.
- Signal metadata appears in a tooltip for selected signals only, when hovering on the name (not checkbox or comment). It disappears when the pointer leaves or the signal is deselected. Dismissing with `×` suppresses the tooltip until deselecting and selecting that signal again. Hovering over a message shows ID, name, DLC, number of signals and message comments.
- Fuzzy search matches message ID, message name and signal name, expands signal matches and highlights them. Clear with `×`.
- Click ID or Name headers to sort ascending/descending.
- Collapse the pane using `‹`; click its left-edge vertical label to restore. In full screen, use the Messages drawer.

### Selected signals

Each card shows the signal name, source (e.g. `0x105 · BCM_105h`), current value, minimum and maximum. Show/Hide affects only plotting. Removing a card is equivalent to deselecting its signal.

Current is the value at the cursor when present, otherwise the playback position. Min/Max are the extrema over the data segment. Collapse using `‹`; when both left panes are collapsed, a 24 px vertical rail remains. In full screen, use the Signals drawer.

### Plot and playback

The persistent toolbar controls playback: Play/Pause/Resume playback, Stop, Step, Animate, speed (0.25×–10× or All data), Loop, and animation interval.

The Graphics toolbar controls plotting: Cursor (single), Dual (two cursors), Box zoom, Fit, X, Y and Full screen. Layout contains axis and other display options; the full-screen toolbar provides the same display options.

| Interaction | Effect |
|---|---|
| Mouse wheel | Zoom the time axis around the pointer. |
| Middle-button drag | Pan the view; left-button drag is reserved for cursors or box zoom. |
| Left-button drag | Move a cursor or draw a zoom rectangle in the relevant mode. |
| Double-click plot | Fit all. |
| Single cursor | Show one movable cursor; select again to remove it. |
| Dual cursor | Show two independently movable cursors and Δt; select again to remove them. |
| Box zoom | Select any rectangle to zoom in both time and amplitude; repeat until exiting the mode. |
| Full screen | Fill the screen while retaining the Graphics toolbar; left panels become drawers. Press Esc to leave (first Esc closes an open menu). |

The bottom time line shows `t = … s`, the actual playback position, not the pointer position. Start, End and Step show trace bounds and tick spacing; dual cursors show Δt.

## Controls at a glance

| Location | Control | Purpose |
|---|---|---|
| Title bar | CANoe Like | Application brand and icon. |
| Title bar | Graphics / Receive / Transmit | View toggles. Solid blue indicates an active selection. |
| Title bar | DBC / Data chips | Change or remove imported files. |
| Title bar | Import DBC/SYM / Import data | Open local files. |
| Title bar | Bus | Connection settings, channel status and disconnect. |
| Title bar | Layout / Help / Language | Workspace and display options, converter and guide, UI language. |
| Title bar | Offline / Live | Connection state. |
| Receive header | Filter / × | Manage or disable filters; an active filter displays its profile name. |
| Graphics toolbar | Box zoom / Fit / X / Y | Plot zoom and fit. |
| Graphics toolbar | Full screen | Fill the display, Esc to exit. |

Buttons provide tooltips. Toggle the corresponding cursor button again to clear its cursor(s).

## Enumeration labels on the Y-axis

Discrete signals with DBC value tables (`VAL_`) may display value labels, e.g. `OFF (0)`, `Level 1 (1)`, … `Invalid (4)`, rather than bare numbers.

This applies only if a value table exists, all logged values are integers, there are at most 16 distinct values, and at least one value exists in the table. Otherwise the ordinary numeric axis is retained for continuous signals such as speed and temperature. The left margin fits the longest label. Enumeration lanes are excluded from amplitude box zoom and Y-axis fit so each value has one tick. Layout's axis-meaning option controls this behavior globally. Imported enumeration labels remain data, regardless of UI language.

---

## Supported formats

| Format | Support | Remarks |
|---|---|---|
| `*.dbc` | Yes | Standard/extended IDs, integers, IEEE floats, value tables, Intel/Motorola, exact single-selector multiplexing. Unsupported layouts retain raw frames and block transmission. |
| `*.sym` | Partial | Common signals, value tables and exact single-selector multiplexing. Complex or inconsistent layouts are not guessed. Inactive branch or length mismatch displays `--`. Missing values in `/f:`, `/o:`, `/e:` or incomplete DBC scaling factors prevent signal editing of affected messages. |
| `*.asc` | Yes | Classic Vector-style ASCII; `base hex`, `base dec`. Relative timestamps accumulate per channel in file order. Conflicting bases or time modes require splitting the file for import/conversion. Direction after ID, as in `1 10A Rx d 8 ...`, is supported. |
| `*.trc`, `*.log`, `*.txt`, `*.csv` | Yes | Common PCAN TRC 1.x / 2.x and Classic candump; TRC 1.0 lacks a direction column. CSV example: `0.125,0x123,01 02`. Invalid-length rows are skipped; import notices separate unrecognized rows from unsupported records (excluding headers). See compatibility details below. |
| `*.blf` | No | Binary format not implemented. |
| Real Bus | Yes | Local bridge `bridge/can_bridge.py` accesses hardware. |

### Conventional trace interoperability

Import data opens local files. Review skipped/unsupported row counts. If no valid frames are present, the current playback is retained. Tests used synthetic files, not the commercial tools themselves.

- Vector-style ASC accepts Classic CAN data records such as `0.1 2 Dx Tx d 0`. One symbol name between ID and direction is allowed, and `x` denotes an extended ID. Display uses numeric record timestamps, not calendar dates. RTR, error events and CAN FD ASC are not data samples.
- [PEAK TRC](https://www.peak-system.com/produktcd/Pdf/English/PEAK_CAN_TRC_File_Format.pdf): tested common CAN data layouts for 1.0–1.3, 2.0, 2.1 and 3.0. Later formats use the file's `$COLUMNS`; O is a millisecond offset. Missing bus column defaults to channel 1. Version 1.0 has no direction; the displayed default Rx does not establish actual reception. Only DT tested for 3.0, not XL. Some 2.x FD records can be read but not all metadata such as ESI can be recovered. RTR, errors and status events are not treated as data frames.
- [candump](https://github.com/linux-can/can-utils/blob/master/candump.c): timestamped Classic logs such as `(1.234567) can0 123#00FF T` or `(1.234567) can0 RX - - 123 [2] 00 FF`. Missing direction displays Rx. can0 maps to channel 1; vcan-only files behave likewise. Mixed files accept canN only and count vcanN as unsupported. Use absolute or relative-to-start seconds; per-frame delta times cannot be inferred. Untimestamped, double-hash FD, RTR and colored terminal output are unsupported.
- Other interfaces with numeric suffixes may first be converted locally. Tested with python-can 4.6.1: `can_logconvert input.log new.asc` (use a new output name). Compact Classic logs from slcan0/slcan1 import as ASC with the first frame at zero, microsecond precision and channels 1/2. Original interface names are lost; identical numeric suffixes merge channels. Do not use this route for mixed interfaces sharing suffixes, backward timestamps or traces requiring absolute times.

> Put any temporary real databases or captures in ignored `local-data/`. CSV and TXT are general formats and are not ignored by extension elsewhere in the repository. Check staged files before committing.

---

## Hosted version (Cloudflare Pages)

**https://canoe-like.pages.dev/** is a static site. Local database/trace import, playback, cursors, zoom, Receive/Transmit inspection, sample data and guide work without installation. Imported files are read locally, not uploaded. Real Bus requires a local bridge and browser permission for local network access.

### Share the tool using only the bridge package

1. Open <https://canoe-like.pages.dev/>.
2. Choose **Help → Get bridge** to download `bridge.zip` (includes the launcher, bridge, dependency list and x64 `PCANBasic.dll`).
3. Extract the entire ZIP to a folder. Do not run it from the archive preview.
4. Install Python 3.9+ (3.12 x64 recommended) and select Add python.exe to PATH at installation.
5. Run `CANoe-Like.bat`. If Python is absent it shows its download address; if python-can or websockets is absent it stops and prints copyable pip commands without installing automatically. Install missing dependencies and run the BAT again.
6. Once the manager starts, select Bus and choose an interface/channel. If an outdated bridge is reported, close it, download and fully extract the current package, then restart.

`[RUN] Starting the bridge manager on 127.0.0.1:8766.` followed by `Close this window or press Ctrl+C to stop.` is normal.

### First connection permission (Chrome / Edge)

A public HTTPS page accessing 127.0.0.1 may require browser local-network permission. Allow the request, then retry in the Bus dialog. Denying or dismissing it prevents the hosted real-bus connection. If denied earlier, change Local network access in the browser's site settings and retry. System/browser-native permission wording depends on its own language.

The BAT opens the same-origin local page by default; this supports recording as well as real-time receive/transmit. `--online` opens the hosted page (no recording). `--local` is equivalent to the default.

### Deployment

Cloudflare Pages configuration is outside the repository and uses static files from main; pushes trigger a rebuild. For a manually managed Pages deployment, upload the complete frontend assets (HTML, CSS, scripts including `lang-en.js`, `lang-zh-CN.js` and `i18n.js`) together with `version.json` and `bridge.zip`; do not omit the language resources when updating the site.

---

## Trace format conversion

Select **Help → Convert logs**, choose an input and output format, then convert and download. No bridge is required; input is neither uploaded nor overwritten. One file is limited to 48 MiB and 1,000,000 frames. This is narrower than ordinary playback: Classic CAN data frames, channels 1–16, microsecond precision. Unknown records, FD, RTR, errors and ASC records missing direction abort conversion.

- Vector-style ASC supports channel, ID, direction, d, DLC and data bytes; relative timestamps are accumulated and exported as absolute seconds. Records with extra physical-layer fields are not converted.
- PCAN TRC auto-detects 1.0–1.3, 2.0, 2.1, 3.0 and consistent headerless 1.x layouts. 2.x/3.0 require their version and standard `$COLUMNS`; only ordinary DT frames convert. Missing bus column defaults to 1; input 1.0 requires confirmation to write Rx because true direction is unavailable.
- For example, convert a PCAN-View 1.1 input to ASC or LOG. TRC output versions include 1.1, 1.2, 1.3, 2.0, 2.1 (default), and 3.0. Conversion between TRC versions is supported. Output 1.1 and 2.0 accept channel 1 only; 1.1 requires 0.1 ms-aligned timestamps. Other inputs are refused rather than silently merged or rounded; choose 2.1. TRC stores millisecond offsets with 1970 as its origin.
- Compact timestamped candump LOG maps can0 to channel 1. Missing direction defaults to Rx. Output uses R/T direction tokens, which some tools may ignore.

Conversion sorts by timestamp and preserves original order for equal timestamps. It transfers frames and numeric timestamps, not calendar dates, annotations or device names. Verified with this project and python-can 4.6.1, not commercial tools.

## Local session recording (software Demo trial)

Extract the newer `bridge.zip`, run `CANoe-Like.bat`, connect the local page, select **Record** on the left side of the persistent toolbar, and start. Pause/resume is supported. Stop ends the current recording; keep the connection active and export ASC before starting a new recording. Choose a directory and a new file name in the native Save As dialog (default Receive.asc). If canceled or disk space is insufficient, keep the connection, address the issue and retry. Wait for ASC saved before disconnecting. Later, use **Record → Exports** in the same local page to copy the path and Import data to reopen it. Recording is off by default; the hosted page cannot record to disk. See [scope and limitations](SESSION_ASC.md).

## Real Bus

USB CAN devices (PCAN, Kvaser, USB-CAN) require vendor drivers and protocols not directly available to the browser. A local manager coordinates the bridge.

```text
CAN device ──USB──> can_bridge.py ──WebSocket──> Browser
                           ↑ start/stop
                 bridge/manager.py ──HTTP API──> Browser
```

The manager detects hardware, controls the bridge according to the page settings, and hosts the static frontend. It listens only on 127.0.0.1. It is in the `bridge/` directory; the hosted bridge package is enough for distribution.

### 1. Dependencies

```bash
pip install -r bridge/requirements.txt
```

python-can enumerates and opens hardware. Direct `can_bridge.py --interface demo` requires only websockets; the BAT checks for both dependencies regardless of interface. Install pyserial separately for automatic SLCAN serial scanning.

### 2. Launch

Run `CANoe-Like.bat`. The manager binds its local port before opening the browser, defaulting to the local page with recording. The updater checks the production site's `version.json`. It verifies downloaded package size, SHA-256 and contents, and completes backup before replacing files. Backup failure leaves originals untouched; replacement failure attempts rollback. Offline startup also recalculates the ordered local package fingerprint to verify the page, bridge, launcher and bundled docs belong to the same release. This fingerprint detects mixed installations, not publisher authenticity.

- **Lock or files in use:** wait for another startup or close the program holding files, then retry. If the verified new package is complete and only update-journal cleanup failed, startup is allowed. A later normal startup retries confirmed journal cleanup while preserving the old backup.
- **Damaged journal or missing backup:** an independently verified complete package may run; retain the evidence and suspend auto-update. Incomplete packages that cannot be restored safely must stop. To recover, use the fresh-folder migration below. Preserve the original directory, user data, log and backups; do not manually remove transaction files.
- The local Help → Get bridge downloads from production and requires the Internet. The V2 hosted page offers the corresponding preview package.

**Historical migration:** if older builds (e.g. `build-2baee5ae9ec6`, `build-e786b29e1f5c`) repeatedly reject the update because root `version.json` is missing, download the package from the hosted Help menu, fully extract to a new directory and run its BAT. Preserve the old directory; do not move manifest files manually.

**Test V2:** download from the V2 page, extract into a fresh directory, run `CANoe-Like.bat --local --no-update`, and verify the build in `bridge/version.json`. Ordinary double-click can check production and switch back. `--no-update` and `CANOE_NO_UPDATE=1` skip the network update only and do not bypass local integrity checking. Use only a known complete package.

```bat
REM Check files, interpreter and dependencies without browser or port
CANoe-Like.bat --check
REM Open hosted page (no local recording)
CANoe-Like.bat --online
REM Skip network update only; still verify the local package
CANoe-Like.bat --no-update
REM Start manager only
CANoe-Like.bat --no-browser
```

| Preflight | Failure handling |
|---|---|
| Bridge files present | Extract the complete package, not run from ZIP preview. |
| Python 3.9+ | Searches project .venv/venv, active virtual environment, PATH, py -3 and common install directories. |
| python-can / websockets import | Prefer an interpreter with both; prints version, bitness and path, or import errors plus interpreter-specific pip commands. No automatic installation. |

Both preflight and package integrity must pass before launching. Alternatively start the manager manually:

```bash
python bridge/manager.py --open-browser
python bridge/manager.py --open-browser --page-url https://canoe-like.pages.dev/
```

If an old bridge-only package lacks static assets, the local page returns 404; open the hosted page instead.

HTTP defaults to port 8766 and WebSocket to 8765; use `--port` and `--ws-port` to change them. Only one page may own a connection: another tab cannot interrupt the owner; disconnect there before connecting elsewhere. Closing/disconnecting releases the bus. Reconnection in the same page is allowed; periodic transmission must be restarted manually.

The manager accepts its own local origin, production, and origins explicitly provided through `--page-url`. For standalone bridge use `--allow-origin`, e.g. `python bridge/can_bridge.py --allow-origin http://127.0.0.1:8080`. A `file://` page is for offline functions only.

### 3. Connect in the browser

1. Import DBC/SYM for signal decoding.
2. Select Bus; the dialog detects manager and hardware.
3. Choose PCAN, Kvaser, USB-CAN, Vector, SocketCAN or demo.
   - Detected interfaces have a check mark and the Channel menu lists usable channels.
   - Undetected interfaces show a brief reason (not detected, virtual only, busy, could not open, error). Selecting one shows details, including original driver error codes.
   - Detect Devices repeats detection; changing bitrate re-probes.
   - Choose bitrate per physical or manually entered channel. Newly detected channels use the last selected bitrate (initially 250 kbit/s). Presets are 125/250/500/1000 kbit/s; Custom accepts an integer in bit/s (e.g. `200000`). Empty, invalid or out-of-range input is rejected rather than replaced by a default. Custom bitrate requires a bridge supporting `custom_bitrate_v1`. Hardware and driver capabilities determine support; PCAN rejects rates it cannot configure exactly; SocketCAN's actual rate is configured by Linux.
4. Connect starts the bridge process and establishes WebSocket. If the hardware is not detected, explicitly choose Demo to start the software interface, or Cancel to leave without starting the bridge.
5. Live status appears. Expand messages to select signals; the plot scrolls and cards update current/min/max.
6. Select Bus → Disconnect to close the data connection and stop the bridge.

After disconnect, retained frames form a Live Session with its time in the Data list. Receive preserves the last view (overwrite: latest values, frame-by-frame: time order), plots remain inspectable and playback is available again. The page retains at most 10 sessions, cleared by reload or closing the page.

**Export a frozen live session.** Select the disconnected session in the Data list, click Export ASC, check session, frame count and notices, and choose Download ASC; cancel during generation if needed. Files are generated locally, not automatically saved or uploaded. Handle raw frames appropriately.

- Export includes all retained channels regardless of displayed channel, filter, overwrite mode or playback position. Rolling display does not affect export; cropped/dropped frames cannot be restored.
- Filename marker `partial` means cropping, loss, rejected frames or channel faults; `unverified` means the final batch was not confirmed. Header comments show retained/cropped counts, reported software drops and check status. The last-batch check compares page and bridge counts only; adapter losses remain unknown.
- Classic CAN data frames only (0–8 bytes). Frozen order, session time in seconds to microseconds, channel, standard/extended ID, Rx/Tx, DLC and bytes are retained. FD, BRS, length mismatch or an unrepresentable exact timestamp aborts the export. Identified RTR frames cannot be exported; old bridges may not report the RTR flag.
- Import data reopens the ASC as a conventional trace. Device names, databases, bookmarks, UI settings and session summaries are not restored. Readback was verified in this project only.

| Interface | Channel example | Requirement |
|---|---|---|
| pcan | PCAN_USBBUS1 / PCAN_USBBUS2 | PEAK driver. |
| kvaser | 0 / 1 | Kvaser driver and channel number. |
| slcan | COM3 / /dev/ttyUSB0 | SLCAN/LAWICEL serial USB-CAN; pyserial recommended. |
| vector | 0 | Vector driver + XL library. |
| socketcan | can0 | Linux only. |
| demo | (empty) | No hardware; generates demo signals (0x123, 200 frames/s). |

Detection enumerates candidates with `python-can.detect_available_configs()` and opens each candidate once to confirm access. A driver installed without physical hardware, such as Kvaser listing channels 0/1, may be excluded.

Without manager or permission: a local page reports manager not detected and exposes a manual bridge address; for example, run `python bridge/can_bridge.py --interface pcan --channel PCAN_USBBUS1 --bitrate 500000` before connecting. The hosted page instead explains local-network permission and provides Retry.

### Live behavior

Update the page and bridge together. Capabilities (`custom_bitrate_v1`, `tx_cycle_v1`, `tx_stats_v1`) are negotiated rather than inferred from version. Older bridges cannot report the last transmission statistics window before a stop.

- Receive All retains original rows across channels and indicates the channel used by the plot and cards. A selected channel applies consistently to plots, cards and cursors; disconnect retains the channel selection, and All can restore merged order.
- Time since last Rx applies to the individual channel. If repeated receive errors meet the disconnect threshold, the affected channel is disabled and periodic transmission stops; other channels continue. A failed periodic row stops without automatic retry. **Stop cyclic / Stop all cyclic** must receive bridge confirmation; reconnect never resumes automatically. A failed shared push/scheduler task closes the entire connection; inspect the bridge message and reconnect. Channels are scheduled independently. Frames already delivered to a driver cannot be recalled; late results from an old task are reported separately.
- Bridge `dropped` counts receive drops only. Tx-record loss means a display record for a confirmed send was lost, not transmission failure. Session cropping and unknown-channel rejection are separate.
- Graphics scrolls over a 5/10/30/60 s display window and retains window + 5 s. Recent session cache trims from over 308,192 frames to 300,000. The disconnected session reports its crop count; use recording for complete capture.
- Playback controls are disabled while live. Cursors, zoom, enumeration-axis labels and Signal Filter remain available.
- Transmit supports one-shot and periodic transmission while connected; editing a defined signal encodes the new raw data.
- The status bar displays cumulative frames, rate and bridge drops.

---

## Project layout

| Path | Responsibility |
|---|---|
| `index.html` / `style.css` | Static workspace structure and unified light engineering UI. |
| `parsers.js` | DBC/SYM and ASC/TRC/LOG parsing, signal decoding/encoding and value-table formatting. |
| `graphics.js` | Canvas signal lanes, cursors, zoom and enumeration axes. |
| `live.js` | WebSocket client, connection state, frames/statistics and TX. |
| `clp.js` | CLPAGE01 paged read-only replay and per-page verification. |
| `app.js` | Workspace coordination, replay, live/receive/transmit, filters, signal cards, controls and guide. |
| `lang-en.js`, `lang-zh-CN.js`, `i18n.js` | English source/fallback, Simplified Chinese translations and language-selection support. |
| `bridge/can_bridge.py` | CAN/WebSocket bridge using python-can or demo with multiple RX channels and TX. |
| `bridge/periodic_tx.py` | Connection-scoped periodic scheduling, per-row start/stop and next-cycle updates. |
| `bridge/manager.py` | Device detection, bridge lifecycle, local web hosting, recording and export. |
| `bridge/self_update.py` | Release discovery, integrity-checked package updates, rollback and user-file preservation. |
| Other `bridge/` modules | Bitrate policy, driver errors, ASC recording, Windows storage, console recording, launcher check/shortcut, dependencies. |
| `bridge/PCANBasic.dll` | PEAK PCAN-Basic user-space library; a compatible installed device driver is still required. |
| `CANoe-Like.bat` | Launcher and dependency preflight; no automatic dependency install. |
| `bridge.zip`, `version.json` | Downloadable package (app/, bridge/, docs/, launcher), manifest, SHA-256 and size for updater checks. |
| `SESSION_ASC.md`, `SESSION_ASC.zh-CN.md` | Recording steps, scope and acceptance boundaries. |
| `tests/`, `tools/` | Frontend, bridge and package checks; demo soak script. |
| `.github/workflows/` | Regression and Windows package smoke CI. |

## Known limitations and engineering behavior

- Conventional trace import loads the entire trace into memory (an earlier test read 170,000 frames in about 0.5 s); large-file chunking is not implemented for these traces. The CLP trial below uses a different paged approach.
- Only database-defined signals are decoded; undefined IDs remain visible in Receive as raw IDs and bytes. Text inputs are decoded as strict UTF-8 first, falling back to GBK; interface translation never changes the input file. The time axis uses original numeric seconds, not calendar timestamps.
- Real CAN requires the local bridge. Multiple channels are opened in one bridge session with channel tags; Receive can filter CAN1/CAN2, Transmit selects a channel per row, load/drops are per channel. Kvaser virtual channels can be enumerated without hardware but cannot be opened; this is not a busy hardware condition.
- Hosted Real Bus requires browser local-network permission; the same-origin local page does not.
- A period of 0 participates only in single-shot sending; otherwise minimum cycle is 50 ms. Local bridge schedules by monotonic time (`tx_cycle_v1`, `tx_stats_v1`). No backlog bursts or automatic restart on reconnect, and OS/driver/bus arbitration prevent hard real-time guarantees. Old bridges must be updated rather than using browser timers. Unchecking a periodic row stops only that row; rechecking a valid row within a running periodic session may resume just that row. Numeric DBC signal edits commit on Enter or blur, enumerations on selection. Valid edits to active rows take effect on their next period; inactive rows are not automatically started. Editing ID, data, period or row structure pauses periodic sending pending review and restart.
- Validate full ID (decimal or 0x hex), at most 8 bytes and matched database DLC before sending. IDs over 0x7FF are extended; explicitly mark lower extended IDs, e.g. `0x123x`. Submitted means the message was given to WebSocket, not that it was sent on the bus.
- New TX rows are unchecked and have no default ID. Replacing, changing or removing the active DBC/SYM clears row enables even when no cycle is active. Raw Data is retained; review before reenabling. Valid undefined raw IDs may still be enabled manually. Already submitted bridge frames cannot be recalled.
- Step advances one frame at a time from the first frame, preserving original order for equal timestamps. A length mismatch retains raw bytes in Receive but does not contribute invalid decoded values to cards/plots.
- Ordinary SYM messages with Valid for all Data Lengths (no fixed length) decode actual received bytes; incomplete signals show `--` without padding or plot samples. Fixed-length TX and multiplex rules are unchanged.
- Select a trace channel to inspect multi-channel logs separately; curves, cards and Receive do not mix IDs from different channels.
- Integer signals up to 64 bits are supported. TX uses decimal scaling/offset calculations for integers wider than 32 bits; if safe conversion is impossible, verify and edit hex Data directly. Plot and ordinary physical values still use JavaScript Number; wide enumerations match exact raw integers. SYM floating point allows negative values, subject to explicit bounds and representability. NaN/Inf transmission is unsupported.

### Regression tests

```bash
node --test tests/*.test.cjs
python -B -m unittest discover -s tests -p "test_*.py"
```

Node 18+ tests cover TX codec, formats, CLP and other frontend tests without CAN hardware. Python regression includes bridge, periodic scheduling, sessions and recording; install websockets>=12 to run Demo integration tests. GitHub Actions checks syntax and runs all applicable tests on source/bridge/package/test changes.

### Manual dual-channel Demo stability check

Run from repository root with Python 3.10+ and websockets>=12. Use `py -3` on Windows or `python3` on Linux as appropriate. The in-memory Demo threads, bridge push and scheduler test masks python-can and opens no network or hardware; regular startup and CI do not run this script.

```sh
python tools/demo_soak.py
python tools/demo_soak.py --seconds 4 --sample 1 --rate 2000 --rounds 5 --restart --stall-ms 350 > stress.jsonl
python tools/demo_soak.py --seconds 1800 --rate 200 --sample 10 > soak30.jsonl
python tools/demo_soak.py --seconds 28800 --rate 200 --sample 60 > soak8h.jsonl
```

Each round opens two Demo channels and verifies 150 ms without automatic TX, then starts 50 and 100 ms periodic rows. `--rate` is target RX frames/s per channel, actual scheduling varies; `--seconds` is observation time. `--restart` stops for 150 ms at midpoint then restarts; `--stall-ms` stalls the event loop once at one-quarter while reader threads continue enqueueing. Run long tests in the foreground on a stable host; keep unique log names and exit codes.

- JSON lines are flushed immediately. Only exit 0 plus final `pass` indicates completion. Runtime failure exits 1, invalid arguments 2, keyboard interrupt 130. Logs without final `pass` are partial evidence.
- Channel arrays are demo1/demo2. `source_rx` counts at the Demo ingress; after draining expect `source_rx == total == rx`. Rates use actual elapsed time including startup/end drain, not the target rate.
- `dropped/tx_dropped` count software queue loss; `pending` counts queued records. `channel_peak_queue` covers all statistics intervals and final drain, including RX/TX. Channel peaks may occur at different times and do not sum to global `peak_queue`. Receiver checks each frame and keeps counters, not histories.
- `rx/tx` are receiver counts; `total/tx_confirmed` are accepted RX and confirmed TX. In-flight records may exist during the round. Completion requires drained queues, equal counts, matching periodic-row counts, no software drops and no within-channel RX reversal. Cross-channel interleaving is reported separately by `merged_rx_backwards`.
- `rx_p99_ms_ceil` and `rx_max_ms` measure bridge timestamp to receiver delay. `tx_max_gap_ms` reports the largest cycle gap excluding intentional stops. Compare stall duration and subsequent `pending` to assess backlog. Verify latency and actual rate independently.
- `rss_peak_mib` reports current RSS then process historical peak; unavailable values are null. Check current post-warm-up memory, thread counts and queues over time. Investigate sustained growth. The script imposes no universal memory/latency threshold; long tests require independent actual-rate, continuity and memory-trend checks.
- This check covers neither browser plotting, trace cropping, WebSocket networking, drivers nor physical bus timing/acknowledgement. Event-loop stalls are not system sleep tests.

### DBC/SYM single-selector multiplexing

Receive selects a branch using raw selector and branch length. Unknown selector/invalid length retains raw Data. Playback and plots keep branches separate; inactive cards show `--`.

Transmit requires explicit branch selection. Switching stops only that row, preserves identical shared fields, clears other bits and encodes the selector. Review Data before enabling. Branch edits take effect next cycle. Manual Data must match the selected branch's selector and length.

DBC (M/mN, exact SG_MUL_VAL_) and SYM (same-name blocks; subsequent blocks may omit ID) share an internal model. SYM may define different fixed lengths per branch; DBC uses a uniform message length. Both support Intel/Motorola selectors. Range matching, dynamic lengths, nested or multiple selectors, and conflicting layouts retain raw frames and block TX.

FD is reserved by protocol fields `fd`, `brs`, future `data_bitrate` and advertised TX frame-format capabilities. Only Classic CAN is enabled; FD/BRS transmission or FD startup is explicitly rejected.

### Maintaining the bridge package

`python tools/package_bridge.py` regenerates `bridge.zip`; `python tools/package_bridge.py --check` compares source and package (including BAT CRLF). V2 runs regression/package validation without writing the repository; commit generated ZIP and manifests with relevant changes. Main pushes affecting page/bridge/package files trigger the Windows package-smoke workflow to repackage and commit `bridge.zip` and `version.json` when needed.

### Language resources and contributions

Run `node --test tests/i18n.test.cjs` for catalog and key checks. The regression workflow runs this test in the full Node suite. Static elements use `data-i18n` keys and dynamic labels use `L10n.t(key)`. For persistent notices use `L10n.notice(element, () => ...)` with the original arguments. Never translate substrings or punctuation in rendered text.

Use fixed state and error codes for decisions. For bridge errors use `Diagnostic(code, english_template, *args)` and `wire()`. Retain the English fallback and literal positional arguments for older pages. A known first-argument cause carries its own `cause: {code, args}`. Render via `L10n.wire(event, field)`. Only code-less legacy envelopes use the legacy decoder. Use `raw` for external text, even when it happens to match a translation.

English is the canonical development and fallback language. Keep Simplified Chinese translations in the corresponding language pack, not business logic. Add matching keys and named placeholders for both languages whenever controls, status, help or error messages change. Keep identifiers, protocol values, file-format syntax and imported values language-independent. Maintain both versions of this README and the in-app manual together. Check both language layouts, script loading via file:// and local/hosted pages, and language resources in the release package. Never convert imported file content because of the chosen UI language.

---

## Single-file CLP read-only replay (trial)

While offline, use Import data to open a local `.clp` (CLPAGE01). Inside CLP, use Import DBC/SYM and select one signal. The CLP database is independent of the ordinary workspace and persists across subsequent CLP files. Seek by chronological position, click Trace's original sequence to select a frame, and use arrow keys on Graphics to navigate points and Enter to return to Trace. Original-sequence lookup scans pages from the beginning; for large files it may be slow and can be canceled. Return to Workspace closes CLP and restores normal traces.

- Dual-channel Classic CAN only, ordered by microseconds and original sequence. Pages contain 512 frames, up to 8,192 pages (4,194,304 frames), up to 16 prefetched pages. Trace is paged; Graphics displays ±1 second around the cursor. Both channels share database and window budget, up to 1,024 raw records on each side including other IDs. When exceeded, it warns and fits actual data; no point dropping. Neighbor-page failure warns and the plot does not connect across unread pages. Graphics caches up to five pages of selected-signal values/position data and reads at most two neighbors concurrently. Database limit: 2 MiB, 5,000 signals; supports one ID's physical values. Non-multiplexed SYM with omitted Len decodes actual byte length, leaving incomplete signals blank and plots discontinuous. Explicit fixed lengths must match. CLP has no ordinary-log bookmarks, multi-signal view or transmit.
- Requires a secure context with Web Crypto. Directory and first page are verified when opened; later pages are verified individually. Digests detect accidental corruption, not origin authenticity; unread pages are not guaranteed intact. A failed page stops playback and attempts to return to the preceding CLP; if none, only already read pages are retained. File content remains in the browser.
- CLP cannot open while connecting or connected. Starting a connection exits CLP and cancels pending imports.

### Windows loopback-only CLP

If direct local opening is restricted, start PowerShell from the extracted package (containing app/index.html). If Python 3 is installed, copy only the frontend resources into a new temporary folder and serve that folder on loopback. Never put logs, databases or recordings into the served directory.

```powershell
$web = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
Copy-Item -LiteralPath 'app/index.html','app/app.js','app/lang-en.js','app/lang-zh-CN.js','app/i18n.js','app/clp.js','app/parsers.js','app/graphics.js','app/live.js','app/style.css' -Destination $web.FullName -ErrorAction Stop
py -3 -I -B -m http.server 8765 --bind 127.0.0.1 --directory "$($web.FullName)"
```

Replace py -3 with python if needed. After startup, open <http://127.0.0.1:8765/index.html> in local Edge/Chrome, import CLP then SYM. If port is busy, change it in both command and URL. Stop with Ctrl+C. This serves only static assets, not the bridge, and requires browser loopback secure-context/Web Crypto support.
