//! The exports of the loader's JavaScript client (`installer/common/rl_wire.js`, `rl_session.js`) as
//! Node.js evaluates them. Without Node.js the test fails, it never skips.

use std::path::Path;
use std::process::Command;

/// Prints one line `key<TAB>value` per entry of an export; a plain value has an empty key.
const PRINT: &str = r#"
const [file, name] = process.argv.slice(1), value = require(file)[name];
if (value === undefined) throw new Error(`${file} exports no ${name}`);
const text = (v) => typeof v === "string" ? v : JSON.stringify(v);
const entries = typeof value === "object" ? Object.entries(value) : [["", value]];
for (const [key, v] of entries) console.log(`${key}\t${text(v)}`);
"#;

/// The entries of the export `name` of a file of `installer/common`, sorted by key.
pub fn entries(file: &str, name: &str) -> Vec<(String, String)> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../common").join(file);
    let output = Command::new("node")
        .args(["-e", PRINT, "--"])
        .arg(path.canonicalize().unwrap_or_else(|err| panic!("{}: {err}", path.display())))
        .arg(name)
        .output()
        .unwrap_or_else(|err| panic!("this test needs Node.js (`node` in PATH): {err}"));
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let text = String::from_utf8(output.stdout).unwrap();
    let mut entries: Vec<_> = text
        .lines()
        .map(|line| line.split_once('\t').unwrap())
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect();
    entries.sort();
    entries
}

/// The export has exactly the entries `owner`, in any order.
#[track_caller]
pub fn assert_entries<K: ToString, V: ToString>(
    file: &str,
    name: &str,
    owner: impl IntoIterator<Item = (K, V)>,
) {
    let mut owner: Vec<_> =
        owner.into_iter().map(|(key, value)| (key.to_string(), value.to_string())).collect();
    owner.sort();
    assert_eq!(entries(file, name), owner, "{name} of {file} (left) against the loader (right)");
}
