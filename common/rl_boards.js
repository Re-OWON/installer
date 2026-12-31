"use strict";
/* The boards that Re:OWON is made for: the text of toolchain/flash/boards.json of the firmware repository, whose reader board_tags.py says
   what each key means. The page and the tool hold a table of their own: a page opened from a disk reads no JSON file, and the table judges a
   release file, so it does not come with one. A change here is the same change there: rl_boards_test.py compares the two.
   Loaded before rl_session.js and rl_stock.js, in the same two ways as rl_wire.js. */
const RLBoards = {
 "unnamed_board": "parallel",
 "boards": {
  "parallel": {
   "fpga": "hds307s",
   "release_file": "REOWON-HDS307S-HDS272-HDS242.UPP",
   "update_version": "V8.8.2",
   "models": [
    {"model": "HDS307S", "tag": "HDS272SE_1", "tried": true},
    {"model": "HDS272S", "tag": "HDS272S_1", "tried": false},
    {"model": "HDS272", "tag": "HDS272_1", "tried": false},
    {"model": "HDS242S", "tag": "HDS242S_1", "tried": false},
    {"model": "HDS242", "tag": "HDS242_1", "tried": false}
   ]
  },
  "hds2102_ls": {
   "fpga": "hds2102_ls",
   "release_file": "REOWON-HDS2102-HDS310S.UPP",
   "update_version": "V4.7.1",
   "models": [
    {"model": "HDS2102S", "tag": "HDS2102S_LS", "tried": false},
    {"model": "HDS2102", "tag": "HDS2102_LS", "tried": false},
    {"model": "HDS310S", "tag": "HDS2102SE_LS", "tried": false}
   ]
  },
  "hds2202_ls": {
   "fpga": "hds2202_ls",
   "release_file": "REOWON-HDS2202-HDS3202S.UPP",
   "update_version": "V2.5.1",
   "models": [
    {"model": "HDS2202S", "tag": "HDS2202S_LS", "tried": false},
    {"model": "HDS2202", "tag": "HDS2202_LS", "tried": false},
    {"model": "HDS3202S", "tag": "HDS2202SE_LS", "tried": false}
   ]
  }
 }
};
if (typeof module === "object") module.exports = RLBoards;
