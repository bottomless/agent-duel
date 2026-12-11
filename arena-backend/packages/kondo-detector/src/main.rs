//! Answers one question for the Arena engine with upstream Kondo's own rules: which project does
//! Kondo see in a directory, and which directories of that project does it call artifacts?
//!
//! Kondo (https://github.com/tbillington/kondo, MIT) is linked as `kondo-lib` and asked through its
//! public `scan`. Nothing here restates a rule, and `clean` is never called: this program deletes
//! nothing and writes nothing but its standard output.
//!
//!     agent-duel-kondo detect <directory>
//!
//! `<directory>` holds probe directories the engine made in its own scratch space. A probe shows
//! one directory of a project one level deep: its entries by name, as empty files, empty
//! directories and links that lead nowhere. Each probe is scanned once and on its own, so Kondo
//! sees all of a directory's markers together and picks its project type, and a project is
//! reported whether or not a directory above it is one too: Kondo's scan stops at the first
//! project it meets on the way down. The scan never follows a symlink and never leaves the file
//! system it started on.
//!
//! Output is JSON lines: a header with this tool's and kondo-lib's versions, one line per probe
//! Kondo recognized, and a footer with the number of probes scanned and of errors. A caller that
//! reads no footer, or a footer with errors, has no answer.

use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use kondo_lib::{scan, ScanOptions};

const TOOL: &str = "agent-duel-kondo";
const PROTOCOL: u32 = 1;
const MANIFEST: &str = include_str!("../Cargo.toml");

/// The kondo-lib version this binary was built against, read from the pin in Cargo.toml.
fn kondo_lib_version() -> String {
    for line in MANIFEST.lines() {
        if let Some(rest) = line.trim().strip_prefix("kondo-lib") {
            let requirement = rest
                .trim_start()
                .trim_start_matches('=')
                .trim()
                .trim_matches('"');
            return requirement.trim_start_matches('=').to_string();
        }
    }
    String::from("unknown")
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for character in value.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn header() -> String {
    format!(
        "{{\"tool\":{},\"version\":{},\"protocol\":{},\"kondoLib\":{},\"followSymlinks\":false,\"sameFileSystem\":true}}",
        json_string(TOOL),
        json_string(env!("CARGO_PKG_VERSION")),
        PROTOCOL,
        json_string(&kondo_lib_version()),
    )
}

fn detect(root: &Path) -> io::Result<()> {
    let options = ScanOptions {
        follow_symlinks: false,
        same_file_system: true,
    };
    let stdout = io::stdout();
    let mut out = stdout.lock();
    writeln!(out, "{}", header())?;

    let mut probes: Vec<(String, PathBuf)> = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        // `file_type` does not follow a link: only a real directory is a probe.
        if !entry.file_type()?.is_dir() {
            continue;
        }
        if let Ok(name) = entry.file_name().into_string() {
            probes.push((name, entry.path()));
        }
    }
    probes.sort();

    let mut errors: u64 = 0;
    for (name, directory) in &probes {
        for found in scan(directory, &options) {
            match found {
                // A probe's directories are empty, so the only project a scan of it can name is the probe.
                Ok(project) if project.path == *directory => {
                    let artifact_dirs: Vec<String> = project
                        .artifact_dirs()
                        .iter()
                        .map(|dir| json_string(&dir.to_string()))
                        .collect();
                    writeln!(
                        out,
                        "{{\"probe\":{},\"projectType\":{},\"artifactDirs\":[{}]}}",
                        json_string(name),
                        json_string(project.type_name()),
                        artifact_dirs.join(","),
                    )?;
                }
                Ok(_) => errors += 1,
                Err(_) => errors += 1,
            }
        }
    }
    writeln!(
        out,
        "{{\"done\":true,\"probes\":{},\"errors\":{}}}",
        probes.len(),
        errors
    )?;
    out.flush()
}

fn main() -> ExitCode {
    let arguments: Vec<String> = env::args().skip(1).collect();
    match arguments.as_slice() {
        [flag] if flag == "--version" => {
            println!("{}", header());
            ExitCode::SUCCESS
        }
        [command, directory] if command == "detect" => match detect(Path::new(directory)) {
            Ok(()) => ExitCode::SUCCESS,
            Err(_) => ExitCode::from(1),
        },
        _ => {
            eprintln!("usage: {} detect <directory> | --version", TOOL);
            ExitCode::from(2)
        }
    }
}
