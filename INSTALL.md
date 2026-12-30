# Install Re:OWON on an OWON scope

**Read this first**

A release has one file for each board. Look up your model:

| model | original firmware before the first install | release file |
|---|---|---|
| HDS307S, HDS272S, HDS272, HDS242S, HDS242 | V8.8.2 | `REOWON-HDS307S-HDS272-HDS242.UPP`. Tried on an HDS307S only |
| HDS2102S, HDS2102, HDS310S | V4.7.1 | `REOWON-HDS2102-HDS310S.UPP`. **Simulated only, it has never run on a scope**: [read this first](#hds2102s-hds2102-and-hds310s-simulated-only) |
| HDS2202S, HDS2202, HDS3202S | V2.5.1 | none yet: [what you can do](#no-reowon-image-for-your-board-yet) |

- The scope shows its version with System key, System, About. An HDS307S, HDS272S, HDS272, HDS242S or HDS242 with another version: connect the scope, the page shows the way.
- An install can leave a scope that does not start. It has been done on one scope so far, an HDS307S, with the tool; the page is tested on a PC only.
- Keep the charger connected the whole time. Never switch the scope off while something is written.
- Keep the first backup in two places. **Without it there is no way back**, and the backup of another scope does not replace it.

## What you need

- the charger, a USB cable, and a PC with 11 MB of room for each backup
- for **the page**, https://re-owon.github.io/installer/ : a desktop browser with Web Serial (Chromium, Chrome, Edge). It loads the release file for your scope itself
- for **the tool**, `reowon.mjs`: the release file for your model from https://github.com/Re-OWON/firmware/releases (`FILE` in the commands below), the installer of the same release, and Node.js 20 or newer; run `npm ci` once in its folder `cli`, then work in the folder of the installer

The page and the tool do the same.

## Install or update

1. Connect the charger and the USB cable, and switch the scope on.
2. **Start the loader**, a small program that runs in the scope until it restarts.
   Page: press "Connect", then "Start the loader". If the page could not load the release file, or was opened from the disk, choose the release file for your model first. When the page asks, press "Connect" again and choose "HDS307S loader".
   Tool: `node cli/reowon.mjs start FILE`
3. **Back up the scope** into a new, empty folder (`DIR`).
   Page: "Back up into a folder…". Tool: `node cli/reowon.mjs backup DIR`
4. **Install.** This takes a few minutes. The PC shows the progress, the scope does not.
   On an HDS2102S, HDS2102 or HDS310S, [send us `report.txt`](#hds2102s-hds2102-and-hds310s-simulated-only) before you install.
   Page: tick the box about the risk and press "Install". Tool: `node cli/reowon.mjs install FILE --backup DIR`
5. After the first install the scope switches itself off: press the power key. After an update it restarts by itself.
   If the screen stays dark or shows RESTORE MODE, switch the scope off and on.

If the installer says that your kind of display has not been tested, nothing has been written yet, and you decide whether to go on.
The same holds if it does not know the original FPGA image of your scope: the scope may then have another board, and a wrong FPGA image could
damage it. You can send us `report.txt` out of the backup as an [issue on GitHub](https://github.com/Re-OWON/firmware/issues) first.

If it says that Re:OWON is not made for the board of your scope, or that the scope names no model tag, nothing has been written and the
install stops there: a wrong FPGA image could damage the scope. It also refuses the release file for another board.
Take the installer and the release file from the same release: it refuses another one.

A release file that you copy to the scope's drive is not installed.

## No Re:OWON image for your board yet

This is for the HDS2202S, HDS2202 and HDS3202S. Do steps 1 to 3 above, then switch the scope off and on: it starts the original firmware.
Nothing is written to the scope. The start of the loader has not been tried on these models. With the tool, steps 2 and 3 are one command:
`node cli/reowon.mjs start FILE --backup DIR`. Any of the release files will do: the loader is the same in all of them.

The backup comes with `report.txt`: model, version, flash chips, checksums, and why nothing is installed. If the installer does not know the
bootloader of your scope, `bootloader.bin` comes too: a copy of that bootloader, the first 50 KB of the processor flash. Neither file holds the
serial number. You can send both to us as an [issue on GitHub](https://github.com/Re-OWON/firmware/issues). Keep the other files for yourself:
they hold the original firmware and the serial number.

## HDS2102S, HDS2102 and HDS310S: simulated only

The release file for these models has been tested in simulations only. It has never run on a scope, and the start of the loader has not been
tried on these models either. We do not know whether the scope starts with it, or whether it measures correctly.

**Before the install:** do steps 1 to 3 above. The backup comes with `report.txt`. Send us this file as an
[issue on GitHub](https://github.com/Re-OWON/firmware/issues), with your model. It does not hold the serial number. The other files
do, and the original firmware too: keep them for yourself.

**After the install** we need a second report. Connect the scope, switch it on and take a backup into another new folder:

- Page: press "Connect", then "Start the loader", then "Back up into a folder…".
- Tool: `node cli/reowon.mjs start FILE --backup DIR`

Before the loader starts, the installer reads the link to the ADC for about 20 seconds. If the scope measures, it then asks for a signal on
CH1: the probe on the 1 kHz output of the scope is enough, and you can go on without a signal. If the scope could not start its ADC, the
installer tries all 8 delays of the ADC clock instead: about a minute more. Then add `report.txt` out of the folder to your issue.
Afterwards switch the scope off and on.

**An HDS2102S, HDS2102 or HDS310S with an original firmware older than V4, such as V2 or V3:** Re:OWON cannot be installed on it over USB. The
loader starts only from V4.7.1, and OWON's own update does not lead from there to V4. The installer cannot make a backup or a report either. We still want to hear of
your scope: open an [issue on GitHub](https://github.com/Re-OWON/firmware/issues) with the model, the version (System key, System, About) and a
photo of the circuit board. To read out such a scope, someone has to open it and connect a debug probe to the board.

**What the installer checks** before it writes. All three values are in `report.txt`:

| | HDS2102S, HDS2102, HDS310S | HDS2202S, HDS2202, HDS3202S | if it is another one |
|---|---|---|---|
| model tag, a short name that OWON stored in the scope | `HDS2102S_LS`, `HDS2102_LS`, `HDS2102SE_LS` | `HDS2202S_LS`, `HDS2202_LS`, `HDS2202SE_LS` | nothing is installed |
| version of the original firmware | V4.7.1 | V2.5.1 | the loader does not start |
| checksum of the original FPGA image | `6B9C037A` | `1A8279E0` | the installer stops before it writes anything, and asks you |

The two groups have different boards: the image for one is refused on the other.

## Go back to the original firmware

You need the first backup, taken before the first install.

1. Copy your files from the scope's drive to the PC. The original firmware may format the drive.
2. Start the loader and take a new backup into another folder: steps 1 to 3 above.
3. Page: in card 4, choose the folder of the first backup, tick the box and press "Write the original firmware".
   Tool: `node cli/reowon.mjs restore FIRST_BACKUP --backup NEW_BACKUP`
4. When the PC says that it is done, switch the scope off and on.

## The scope does not start

**Dark or frozen screen.** Connect the charger and the USB cable, then hold the System key while you switch the scope on. When the light of
the Run/Stop key changes between red and green, or the PC shows a new serial port, the scope waits for the loader: do "Install or update" from step 2.

**The screen says RESTORE MODE, FPGA IMAGE BROKEN.** Switch the scope off and on once. If the text comes back, do "Install or update" from
step 1; the USB connection still works.

## When something is cut

**The USB cable came out, or the PC stopped.** Leave the scope on. Plug the cable in again, press "Connect" (tool: `node cli/reowon.mjs status`)
and do what the PC says. If it had begun to write, take a new backup into another folder first.

**The loader does not answer.** Leave the scope on for five minutes, plug the cable in again, also try another USB socket, and connect. Only if
a second try fails too, or the PC shows no port of the scope: hold the power key for two seconds, switch the scope on and go on as after a power cut.

**The scope lost its power.** Start the loader again, take a new backup into another folder, and repeat the install or the way back
from its beginning with the same files. If the scope does not start, see the section above.

**Still dark, and no port on the PC.** Switch the scope off, then on with the Save key held, and try once more. If that does not help, the
scope must be opened and repaired with a debug probe (SWD) or a flash clip. A power cut in the wrong second of a write can cause this.
