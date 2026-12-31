# Install Re:OWON on an OWON scope

**Read this first**

A release has one file for each board. Look up your model:

| model | original firmware before the first install | release file |
|---|---|---|
| HDS307S, HDS272S, HDS272, HDS242S, HDS242 | V8.8.2 | `reowon-hds307s-update-….upp` |
| HDS2102S, HDS2102, HDS310S | V4.7.1 | `reowon-hds2102_ls-update-….upp` |
| HDS2202S, HDS2202, HDS3202S | V2.5.1 | `reowon-hds2202_ls-update-….upp` |

- HDS2102S, HDS2102 and HDS310S: at most 125 MSa/s for each channel with both on, 250 MSa/s with one on. A signal above 62.5 MHz, with one channel on above 125 MHz, shows a wrong, lower frequency.
- HDS2202S, HDS2202 and HDS3202S: at most 125 MSa/s, with one channel on too. A signal above 62.5 MHz shows a wrong, lower frequency.
- The scope shows its version with System key, System, About. An HDS307S, HDS272S, HDS272, HDS242S or HDS242 with another version: connect the scope, the page shows the way.
- Tried on an HDS307S only. An install can leave a scope that does not start.
- Keep the charger connected the whole time. Never switch the scope off while something is written.
- Keep the first backup in two places. **Without it there is no way back**, and the backup of another scope does not replace it.

## What you need

- the charger, a USB cable, and a PC with 11 MB of room for each backup
- for **the page**, https://re-owon.github.io/installer/ : a desktop browser with Web Serial (Chromium, Chrome, Edge). It loads the release file for your scope itself
- for **the tool**, `reowon.mjs`: the release file for your model from https://github.com/Re-OWON/firmware/releases (`FILE` in the commands below), the installer of the same release, and Node.js 20 or newer; run `npm ci` once in its folder `cli`, then work in the folder of the installer

The page and the tool do the same.

## Install or update

The steps have the numbers of the cards on the page.

1. **Connect the scope.** Connect the charger and the USB cable, and switch the scope on. Then start the loader, a small program that runs in the scope until it restarts.
   Page: press "Connect", then "Start the loader". If the page could not load the release file, or was opened from the disk, choose the release file for your model first. When the page asks, press "Connect" again and choose "HDS307S loader".
   Tool: `node cli/reowon.mjs start FILE --backup DIR`. This takes the backup of step 2 too; `DIR` is a new, empty folder.
2. **Back up the scope** into a new, empty folder.
   Page: "Back up into a folder…". Tool: step 1 has done it; for another backup while the loader runs, `node cli/reowon.mjs backup DIR`
   From an HDS272S, HDS272, HDS242S or HDS242 with the original firmware, and from an HDS2102S, HDS2102, HDS310S, HDS2202S, HDS2202 or HDS3202S
   whose firmware still starts, please send us `report.txt` from the backup folder as an [issue on GitHub](https://github.com/Re-OWON/firmware/issues).
   It does not hold the serial number. The other files do: keep them for yourself.
3. **Install.** This takes a few minutes. The PC shows the progress, the scope does not.
   Page: tick the box about the risk and press "Install". Tool: `node cli/reowon.mjs install FILE --backup DIR`
   After the first install the scope switches itself off: press the power key. After an update it restarts by itself; if an earlier try was
   cut short, it may switch itself off here too.
   If the screen stays dark or shows RESTORE MODE, switch the scope off and on.

If the installer says that your kind of display has not been tested, nothing has been written yet, and you decide whether to go on.
The same holds if it does not know the original FPGA image of your scope: the scope may then have another board, and a wrong FPGA image could
damage it. You can send us `report.txt` out of the backup as an [issue on GitHub](https://github.com/Re-OWON/firmware/issues) first.

If it says that there is no Re:OWON image for the board of your scope, or that the scope names no model tag, nothing has been written and the
install stops there: a wrong FPGA image could damage the scope. It also refuses the release file for another board.
Take the installer and the release file from the same release: it refuses another one.

A `reowon-…-update-….upp` that you copy to the scope's drive is not installed.

## Last way: the loader as an update file

For an HDS307S, HDS272S, HDS272, HDS242S or HDS242, if "Start the loader" fails, the PC does not find the scope, or you cannot update an older
V8 to V8.8.2. Simulated, not run on a scope. It replaces the original app **without a backup of it**: first get OWON's update file for your model
from https://en.owon.com.cn/download.html and keep it, the way back needs it (tool: `--owon-file`).
Take `reowon-hds307s-starter_<model>-….upp` from the [release](https://github.com/Re-OWON/firmware/releases). On the scope: System key, F4, USB: MSC. Copy the file to
the drive as `Scope.upp`. Then System key, System, 1/2, Upgrade. After the update do "Install or update" from step 2; on the page press "Connect" first.

## Your scope is not in the table above

The installer does not start the loader on it: nothing is written, and there is no backup. We still want to hear of your scope: open an
[issue on GitHub](https://github.com/Re-OWON/firmware/issues) with the model, the version (System key, System, About) and a photo of the
circuit board.

## What you can send us

The backup of a scope with the original firmware comes with `report.txt`: model, version, flash chips, checksums, and why nothing is installed, if so.
If the installer does not know the bootloader of your scope, it installs nothing, and `bootloader.bin` comes too: a copy of that bootloader, the
first 50 KB of the processor flash. Neither file holds the serial number. You can send both to us as an
[issue on GitHub](https://github.com/Re-OWON/firmware/issues). Keep the other files for yourself: they hold the original firmware and the serial number.

## What the installer checks

When you start the loader from the Re:OWON firmware on an HDS2102S, HDS2102, HDS310S, HDS2202S, HDS2202 or HDS3202S, the installer first reads the link
to the ADC for `report.txt`; the tool does so with `--backup`. This takes about 20 seconds, and up to a minute more when the ADC did not start.
It may ask for a signal on CH1: the probe on the 1 kHz output of the scope is enough, and you can go on without a signal.

**An HDS2102S, HDS2102 or HDS310S with an original firmware older than V4, such as V2 or V3:** Re:OWON cannot be installed on it over USB. The
loader starts only from V4.7.1, and OWON's own update does not lead from there to V4. The installer cannot make a backup or a report either. We still want to hear of
your scope: open an [issue on GitHub](https://github.com/Re-OWON/firmware/issues) with the model, the version (System key, System, About) and a
photo of the circuit board. To read out such a scope, someone has to open it and connect a debug probe to the board.

Before it writes, the installer checks three values. All of them are in `report.txt`:

| | HDS2102S, HDS2102, HDS310S | HDS2202S, HDS2202, HDS3202S | if it is another one |
|---|---|---|---|
| model tag, a short name that OWON stored in the scope | `HDS2102S_LS`, `HDS2102_LS`, `HDS2102SE_LS` | `HDS2202S_LS`, `HDS2202_LS`, `HDS2202SE_LS` | nothing is installed |
| version of the original firmware | V4.7.1 | V2.5.1 | the loader does not start |
| checksum of the original FPGA image | `6B9C037A` | `1A8279E0` | the installer stops before it writes anything, and asks you |

The two groups have different boards: the image for one is refused on the other.

## Go back to the original firmware

You need the first backup, taken before the first install.

1. Copy your files from the scope's drive to the PC. The original firmware may format the drive.
2. Start the loader and take a new backup into another folder: steps 1 and 2 above.
3. Page: in card 4, choose the folder of the first backup, tick the box and press "Write the original firmware".
   Tool: `node cli/reowon.mjs restore FIRST_BACKUP --backup NEW_BACKUP`
4. When the PC says that it is done, switch the scope off and on.

## The scope does not start

**Dark or frozen screen.** Connect the charger and the USB cable, then hold the System key while you switch the scope on. When the light of
the Run/Stop key changes between red and green, or the PC shows a new serial port, the scope waits for the loader: do "Install or update" from step 1.

**The screen says RESTORE MODE, FPGA IMAGE BROKEN.** Switch the scope off and on once. If the text comes back, do "Install or update" from
step 1; the USB connection still works.

## When something is cut

**The USB cable came out, or the PC stopped.** Leave the scope on. Plug the cable in again, press "Connect" (tool: `node cli/reowon.mjs status`)
and do what the PC says. If it had begun to write, take a new backup into another folder first.

**The loader does not answer.** Leave the scope on for five minutes, plug the cable in again, also try another USB socket, and connect. Only if
a second try fails too, or the PC shows no port of the scope: hold the power key for two seconds, switch the scope on and go on as after a power cut.

**The scope lost its power.** Start the loader again, take a new backup into another folder, and repeat the install or the way back
from its beginning with the same files. If the scope does not start, see the section above.

**Still dark, and no port on the PC.** Switch the scope off, then on with the Save key held, and try once more; this has not been tried on a scope yet. If that does not help, the
scope must be opened and repaired with a debug probe (SWD) or a flash clip. A power cut in the wrong second of a write can cause this; in the last
seconds of `rescue` (page: "Write the original app") it does.
