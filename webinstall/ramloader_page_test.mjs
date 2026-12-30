// The test of install.html under node: the cases by what the user does, one file each, run side by side by runCases() of
// ramloader_page_harness.mjs, each on a unit of its own. Run by ramloader_page_test.py, which gives the arguments. Opens no port.
import {runCases} from "./ramloader_page_harness.mjs";
import "./ramloader_page_connect_cases.mjs";
import "./ramloader_page_start_cases.mjs";
import "./ramloader_page_backup_cases.mjs";
import "./ramloader_page_unread_cases.mjs";
import "./ramloader_page_choose_cases.mjs";
import "./ramloader_page_write_cases.mjs";
import "./ramloader_page_install_cases.mjs";
import "./ramloader_page_restore_cases.mjs";
import "./ramloader_page_rescue_cases.mjs";
import "./ramloader_page_look_cases.mjs";
import "./ramloader_page_draw_cases.mjs";
import "./ramloader_page_update_cases.mjs";
import "./ramloader_page_pin_cases.mjs";

await runCases();
