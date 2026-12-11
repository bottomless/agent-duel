# agent-duel-kondo

A read-only helper for research snapshots. It links upstream
[Kondo](https://github.com/tbillington/kondo) (`kondo-lib`, MIT, © 2020 Trent Billington; the
released crate has no license file, so `LICENSE-KONDO` here carries it and ships with the app) and
asks its `scan` which project it sees in a directory and which directories of that project it calls
artifacts. The engine uses the answer to leave dependency and build directories out of a battle's
staged-inputs archive ([docs/arena.md](../../../docs/arena.md)).

It never calls Kondo's `clean`, deletes nothing, and scans only probe directories the engine
creates in its own scratch space, never a project.

`kondo-lib` is pinned to one exact version in `Cargo.toml`, and every decision the engine records
carries it. To move to a newer Kondo, change the pin, run `cargo update -p kondo-lib`, commit
`Cargo.lock`, and bump this crate's version.

Build it with `npm --prefix packages/desktop run build:kondo-detector`. The desktop build copies the
binary beside the compiled engine; a source run reads it from `target/release/`.
