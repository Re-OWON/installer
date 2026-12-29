# Install the Re:OWON firmware, update it, repair it, and the way back

Re:OWON is a new firmware for the OWON HDS307S oscilloscope. You put it on the scope with a PC and a USB cable. One file holds all
of it: `REOWON.UPP`, the **release file**. The same file is used for the first install, for every update and for a repair.

It always goes in the same three steps:

1. **Start the loader.** The loader is a small program that the PC sends into the scope's memory. It is not installed.
2. **Take a backup.** The loader reads all memories of the scope, and the PC stores them as files.
3. **Install.** The loader writes the release file into the scope. After the first install the scope switches itself off;
   press the power key to start the new firmware. After an update it restarts by itself.

You can do this with one of two programs. Both do the same:

- **the page**, "Re:OWON installer": a web page. On the website it is under "Installer"; in the
  sources it is `toolchain/flash/ramloader.html`, which you open from your disk;
- **the tool**: `toolchain/flash/reowon.mjs`, a program for the command line.

For a developer: `docs/17-dualboot-mcu.md` of the sources, section "RAM loader".

**State, December 2026.** The tool has done all three jobs on the one scope of the authors: the first install over the original firmware
(twice), the way back to it (once) and updates (three times). Every checksum was right, and the scope started each time. A backup took about
75 seconds, a first install or the way back a little over three minutes more. The page has not been used with a scope: it is tested
on a PC, against the loader's own code. No write has been cut on a scope, so everything below about cuts describes the programs
and their tests, not an experience. The whole list: `docs/17-dualboot-mcu.md` of the sources, "Not run on a scope yet".

## Words

| Word | Meaning |
|---|---|
| loader | the program in the scope's memory that reads and writes the flash chips; gone when the scope is switched off |
| bootloader | the small program in the scope that starts first at power-on and then starts the firmware |
| firmware, app | the program that makes the scope a scope; the page and the tool call it "the app" |
| FPGA image | the data for the FPGA, the chip that takes the samples. Its memory has two places: slot A is loaded at power-on, slot B holds the restore image |
| restore image | a small FPGA image that only shows the two lines RESTORE MODE and FPGA IMAGE BROKEN. The FPGA loads it when the image in slot A is broken |
| drive | the scope's own memory for your files: recordings, screenshots, settings |

The release file holds five parts: the loader, the bootloader, the app, the FPGA image for slot A and the restore image,
which goes into slot B.

## What you need

- an OWON HDS307S. For the first install: original firmware V8.8.2 (System key, System, About); the start of the loader is made
  for this version only. The loader replaces only the one original bootloader it knows and refuses any other
- the charger connected the whole time, and a battery reading of 3.5 V or more: the loader refuses to write below it
- a PC with a USB cable, and about 11 MB of room for each backup
- for the page: a current desktop browser that offers Web Serial, such as Chromium. For the tool: Node.js 20 or newer
- the release file, `REOWON.UPP`. It is not in this source tree. Use it with the page and the tool of the same release: they accept
  only the one loader that belongs to them (its checksum is in `toolchain/flash/ramloader.pin`)

## Open the page, or prepare the tool

**The page.** On the website, open "Installer" and press "Open the installer". From the sources,
open `toolchain/flash/ramloader.html` in the browser, and keep the folders `toolchain/flash/` and `toolchain/ramlaunch/`
together as they are: the page loads its scripts from both. It loads nothing from another server and sends nothing anywhere. It has four
cards: 1 "Connect the scope", 2 "Back up the scope", 3 "Install", 4 "Back to the original firmware". The panel "Next step" at the top
always tells what to do next. When a button is off, the reason stands beside it.

**The tool.** Once, in the directory `toolchain/`, fetch the one package it needs (the serial port):

    npm ci

Then work in `toolchain/flash/`:

    node reowon.mjs --help

prints every command. `node reowon.mjs status` tells what the loader says about itself and the scope. Exit code 0 = done, 1 = a
failure or a stop, told in one sentence, 2 = a wrong command line.

In the commands below, `REOWON.UPP` is the path of the release file and `DIR` a new folder for the backup.

## Install and update

The steps are the same for the first install and for an update. Before you begin, connect the charger and the USB cable and switch the
scope on.

### Step 1: start the loader

Page, card 1:

1. Press "Connect" and choose the scope in the list of the browser.
2. Choose the release file in the row "Release file (REOWON.UPP)".
3. Press "Start the loader".
4. The loader is a new USB device for the PC. When the page asks for it, press "Connect" once more and choose the port
   "HDS307S loader".

Tool; the first command only checks the file and names the port, the second one starts the loader:

    node reowon.mjs start REOWON.UPP --dry
    node reowon.mjs start REOWON.UPP

The scope's usual USB devices disappear from the PC and the serial port "HDS307S loader" appears. When the scope already runs the
Re:OWON firmware, its screen shows "Starting the RAM loader" first. How the original firmware takes the loader:
`docs/50-stock-ram-launch.md` of the sources.

The loader runs until the scope restarts or is switched off with the power key. After 30 minutes without a request it switches the
scope off, except while the bootloader is only partly written.

### Step 2: take the backup

Page, card 2: press "Back up into a folder…" and choose a new, empty folder. In a browser that cannot save into a folder, press
"Download the backup files", then choose the saved files again in the row below the button.

Tool:

    node reowon.mjs backup DIR

Nothing is written without a backup: the loader waits until the PC has proven that it read the whole internal flash.

The backup holds `internal.bin` (512 KB), `option.bin`, `drive.bin` (8 MB), `fpga.bin` (2 MB) and, written last, `manifest.json`. A
folder without `manifest.json` is no backup. After the app or the bootloader was written, a backup is out of date: the next install
needs a new one, in another folder.

**Keep the first backup, made while the original firmware is still on the scope, in two places.** It holds the original
firmware, the original bootloader, the original FPGA image and the factory calibration of this one scope. The way back needs it.
**Without it there is no way back**, and the backup of another scope does not replace it.

### Step 3: install

Both programs first tell the kind of display that this scope has, for example "Display kind of this scope: type 1." They read it from the
backup. On every kind other than type 1 they stop before anything is written, because Re:OWON has not been tested on such a scope:
read [The display of your scope](#the-display-of-your-scope), then decide.

Page, card 3: the page takes the release file that you chose in card 1. On a kind other than type 1 it asks "This display kind has not been
tested on a real scope yet. Do you want to go on?"; to go on, tick "Yes, install on this scope all the same." A new backup asks again. Tick
"I understand that the scope may not start again if this step is interrupted." and press "Install".

Tool, with the backup of step 2 as `DIR`:

    node reowon.mjs install REOWON.UPP --backup DIR --dry
    node reowon.mjs install REOWON.UPP --backup DIR

The first command, with `--dry`, only checks the files and the backup and tells the kind of display; it opens no port and writes nothing.
On a kind other than type 1 both commands stop with "This display kind has not been tested on a real scope yet: nothing was written." and
exit code 1. To install all the same, add `--untested-display`:

    node reowon.mjs install REOWON.UPP --backup DIR --untested-display

The way back to the original firmware never asks about the display.

**Do not switch the scope off and do not unplug the charger.** The scope does not show the progress; the PC does. The install writes, in
this order:

1. the bootloader, unless the scope has the same one already;
2. the app;
3. the restore image into FPGA slot B. When it is whole, the loader adds the jump record, 22 bytes in front of slot B that lead the FPGA
   there when slot A is broken. The record is written once and stays;
4. the FPGA image into slot A.

What the scope has already is not written again, so an update normally leaves slot B as it is. The factory calibration is never written.

At the end of the **first install** the scope switches itself off. Press the power key: the new firmware starts. The FPGA image of the
original firmware still runs until then, and only a power-on replaces it.

At the end of an **update** the scope restarts and loads the new FPGA image itself; the power key is not needed. If the screen stays
dark, switch the scope off and on. That can happen when a first install was cut and you finish it with the tool or with a page that you
opened anew: they do not know that it began on the original firmware.

If the screen still shows RESTORE MODE, switch the scope off and on (see [RESTORE MODE](#restore-mode)).
After the first install the note `Settings format changed - factory settings` is normal once.

The scope is neither switched off nor restarted when the app or the bootloader in it is not whole. The page or the tool then
says so, and says what to do next. Follow that text.

### Single files, for special cases

You do not need these for an install or an update. The drive is not part of the release file and is written only from a file of its
own. FPGA slot B gets the restore image of the release file; a file of its own for slot B takes the place of that image.

- Page: card 3, "Single files", the rows "Drive" and "FPGA slot B". Slot B also needs the tick at "Allow writing FPGA slot B".
- Tool: add `--drive FILE`, or `--fpga-b FILE --unfreeze`, to the install command.

An image for the drive replaces all files on it. Slot B is the place of the restore image: give no file for it unless you know that you need it.

To copy your own files, use the drive that the running firmware shows on the PC. A release file that you copy to that drive is not
installed.

## The display of your scope

The original firmware knows several kinds of display. A mark in the scope's factory data says which one is built in, and at every start
the firmware sends that display its settings. Re:OWON reads the same mark and does the same, except for the differences below.

| Kind | The original firmware sends | Re:OWON sends | Difference |
|---|---|---|---|
| type 1 | 48 settings | the first 46 of them, in the same order | two settings of the display's one-time memory are left out |
| type 2 | the same 48, three of them with other values | the same 46, with these three values | as type 1 |
| U | one setting: the voltage that is stored in the scope | the same setting | the hidden service keys that change the stored voltage are not there |
| Z | nothing | nothing | none |
| unknown (the mark is none of these) | longer messages, which its FPGA cuts into pieces; what arrives is not known | nothing | not copied, because it would not be safe |

The five differences from the original firmware:

1. The two settings of the one-time memory are not sent, and our FPGA image refuses them. As far as we can tell they only say "do not
   program", which is the state of the chip anyway; a fault there could never be repaired.
2. A scope whose kind is none of type 1, type 2, U and Z gets nothing. Whether there is an HDS307S like that is not known.
3. The hidden service keys that change the stored voltage do not exist. The value is only read, never written.
4. The lamp: Brightness goes in ten even steps, 10 % to 100 %. The original uses a curve: 7, 10, 15, 22, 31, 42, 55, 70, 87, 100 %. A
   scope with the letter U gets the original's stronger curve: 20, 23, 28, 35, 44, 55, 68, 83, 100, 100 %.
5. The circuit that sends the settings is made from the data sheet of the display chip, not copied. It sends the same bits in the same order with
   the same pause; the exact times of the edges may differ, inside the limits of the data sheet.

**Tested on a real display of type 1 only**: the authors have one scope, and it is of this type. The settings of type 1 were tried on it by
hand, with the original FPGA image; since December 2026 Re:OWON sends all 46 by itself at the start of this scope. Nobody has judged the
picture with them by eye yet. The other kinds get what the table says, but nobody has seen the result. We found nothing that can break
a display. The worst we expect is a wrong tint, flicker or no picture; then take [the way back](#the-way-back-to-the-original-firmware) with your first backup.

If your scope has another kind than type 1, please tell us, also when all is well:

- the line "Display kind of this scope: ..." of the installer, or the line `Display` of System > System > About;
- what you see: colours, brightness, flicker, and whether the picture stands still and in the right place;
- the print on the flat cable of the display, if the scope is open anyway. Do not open it for this.

## Repair: the firmware does not start

The bootloader opens a serial port for the loader when

- there is no valid firmware (a write was cut), or
- the firmware hung at three starts in a row (about 20 s each), or
- you hold the System key while you switch the scope on.

The screen is dark, or the last picture stays on it, frozen. The light of the Run/Stop key changes between red and green about once a
second (an older bootloader leaves it dark). On the PC a serial port with the USB id 5345:1237 appears; this is the rescue mode. While the loader runs, the light
stays red. Do the three steps of "Install and update" again, from step 1: the page and the tool know the rescue mode and start the
loader over this port, with the same buttons and the same commands. On the authors' scope the System key has opened this
port; the loader has not been started over it there yet. The power key switches the scope off. There is no access to single files on the
drive in this state; the backup still reads the whole drive as one image.

## RESTORE MODE

The screen is black with two white lines in the middle:

    RESTORE MODE
    FPGA IMAGE BROKEN

The FPGA has loaded the restore image from slot B, because the image in slot A is broken, or because you held Save while you switched
the scope on. There are no traces and no menus, and you cannot measure. The firmware still runs behind this picture: the USB serial
port, the drive on the PC and the start of the loader work.

1. Switch the scope off and on once, without holding Save. If slot A is whole, the normal screen is back.
2. If the two lines come again, slot A is broken. Connect the charger and the USB cable and do the three steps of "Install and update"
   again, from step 1, with the release file.
3. At the end the scope restarts and loads the new FPGA image itself. If the screen stays dark or still shows RESTORE MODE, switch the
   scope off and on.

The authors' scope has loaded the restore image on a command, and the serial port and the drive worked behind it; nobody looked at the
screen. Not tried on a scope yet: the way to it through the jump record that our loader writes, and Save at power-on with our bootloader.
Save works only on a scope that has the restore image and the jump record; without them the result is not known.

## The way back to the original firmware

The page and the tool can write the original firmware back from **this scope's own first backup**; no file from OWON is needed.
The tool has done it once on the authors' scope, in December 2026, and the original firmware started afterwards. The page has done it on
a PC only.

1. Copy what you want to keep from the scope's drive to the PC: the original firmware may format the drive.
2. Start the loader and take a new backup into another folder: steps 1 and 2 of "Install and update". Do not press "Install".
3. Page, card 4 "Back to the original firmware": press "Choose the folder of the original backup…" and choose the first backup, taken
   before the first install. A browser that cannot open a folder shows the row "Files of the original backup" instead. Tick
   "I understand that the scope may not start again if this step is interrupted." and press "Write the original firmware".
   In two short moments of that write a power cut leaves a scope that does not start at all; it then needs the opened case and a debug probe.

   Tool, with `ORIGINAL_DIR` = that first backup and `DIR` = the new one of step 2:

       node reowon.mjs restore ORIGINAL_DIR --backup DIR

   Both send three parts of the first backup, always in this order: the FPGA image of slot A, the original firmware, the
   original bootloader.
4. Here the scope does not restart by itself. When the page or the tool says that the original firmware is written, switch the scope
   off and on: the original bootloader starts the original firmware.

The way back does not change slot B of the FPGA's memory: the restore image of the install and the jump record stay in it. The factory calibration was never written, so it is still in place.

## When something is cut

**The USB cable is out, or the PC stops; the scope keeps its power.** The loader stays up. Leave the scope switched on, plug in again
and do what the page or the tool says. It is the same step again. When the app or the bootloader was already being written, take a new
backup into another folder first.

**The loader does not answer after the bootloader was confirmed, or while the way back writes the original bootloader.** Leave the scope on, wait five minutes, plug the USB cable in again and
connect (tool: `status`). A scope that has restarted by itself is in one of the states of the row "bootloader" below. When the second
try gets no answer either, or the PC shows no port of the scope, one thing is left: hold the power key for two seconds to switch the
scope off, switch it on and go on as after a power cut. If the bootloader was half written, the scope may then not start.
On the way back one minute is enough, and try another USB socket of the PC before the power key.

**The power is cut** (empty battery, a held power key). Start the loader again, take a new backup into another folder and
repeat the install or the way back from its beginning, with the same files.
What the scope does until then:

| Cut during | The scope afterwards | What to do |
|---|---|---|
| backup, or any check before a write | as before | start again |
| app | dark screen, the bootloader's port 5345:1237 | start the loader over this port, install again |
| restore image, slot B | the new app with the FPGA image from before the install | start the loader, install again |
| FPGA image, slot A | no whole FPGA image in slot A: the screen shows [RESTORE MODE](#restore-mode), or stays dark | see below |
| bootloader | the old bootloader, the firmware directly, or the new bootloader | install again; two short moments need an SWD probe, see below |
| drive | files on the drive may be damaged | write the drive again, or format it from the PC |
| way back, FPGA image | as "FPGA image, slot A" | see below, then all three parts again |
| way back, original firmware | dark screen, the bootloader's port 5345:1237 | start the loader over this port, all three parts again |
| way back, original bootloader | dark screen with the port 5345:1237, or the original firmware started directly, or the original firmware as before the install | start the loader, all three parts again; the same two short moments |

**Two short moments need an SWD probe.** In every write of a bootloader, the install and the way back included, the first page of
the flash is erased and written twice, about a tenth of a second each. A cut inside one of them leaves a scope that does not start
at all. It needs the opened case and a debug probe.

**A cut in the FPGA image.** The loader needs no FPGA image, so it can write the image again. The app is whole at that point: start the
loader as in step 1, or hold the System key at power-on to get the bootloader's port. Slot B is written before slot A, so the FPGA is meant
to load the restore image by itself (not tried on a scope yet).

One short moment is different: at the start of the write to slot A its first block is erased, for at most about two seconds. After a cut there
the FPGA finds no image at all. The screen has no picture, and the FPGA may keep the connection to its memory chip busy (seen for a whole
minute with an empty slot B). The loader then refuses to write, and the page or the tool tells you to switch the scope off, switch it on with
Save held and start the install again. Try that; whether it helps with an erased slot A is not known. If it does not, a flash clip
on the FPGA's memory chip or the FPGA's JTAG is needed.

## What you give up

Against the original firmware's own update:

- an update needs a PC with the page or the tool; a file manager and the scope's menu are not enough
- the scope shows no progress and no battery text while the loader runs
- when the firmware does not start, the files on the drive cannot be opened from the PC, only read as one image
- the first install does not go through the original update menu; it depends on starting the loader from the original firmware
- there is no way back without the page or the tool on a PC, and none without the first backup of this same scope
