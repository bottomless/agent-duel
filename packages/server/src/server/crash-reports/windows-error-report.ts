import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CrashReportSection } from "./store.js";

// What Windows recorded about an engine that died of a fast fail: `abort()` in native code, which
// is also how JavaScriptCore's own assertions end on Windows, exits with 0xC0000409 and prints
// nothing. The engine turns Windows error reporting back on for this
// (`arena-backend/packages/opencode/src/arena/crash-diagnostics.ts`). Event 1000 ("Application
// Error") names the process and the faulting module as it dies; event 1001 ("Windows Error
// Reporting") adds the fast-fail code a few seconds later. Neither line carries a path.

/** How long after the exit to wait for Windows to file its report. */
const REPORT_WAIT_MS = 15_000;
const POLL_INTERVAL_MS = 1_000;
const QUERY_TIMEOUT_MS = 5_000;
const CRASH_EVENTS_XPATH =
  "*[System[Provider[@Name='Application Error'] and EventID=1000 and TimeCreated[timediff(@SystemTime) <= 600000]]]";
const runFile = promisify(execFile);
const REPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The `__fastfail` codes a crash in this app can plausibly raise (winnt.h).
const FAST_FAIL_CODES: Record<number, string> = {
  2: "FAST_FAIL_STACK_COOKIE_CHECK_FAILURE, a stack buffer overrun",
  3: "FAST_FAIL_CORRUPT_LIST_ENTRY, a corrupted linked list",
  5: "FAST_FAIL_INVALID_ARG, a C runtime call with an invalid argument such as a closed file descriptor",
  7: "FAST_FAIL_FATAL_APP_EXIT, abort() or std::terminate",
  10: "FAST_FAIL_GUARD_ICALL_CHECK_FAILURE, an indirect call Control Flow Guard refused",
};

/** Runs an XPath query on the Application log and returns `wevtutil`'s XML. */
export type QueryEvents = (xpath: string) => Promise<string>;

type EventFields = ReadonlyMap<string, string>;

/** Whether an exit code is a Windows crash status (NTSTATUS error), which Windows may report. */
export function isWindowsCrashExit(
  code: number | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && code !== null && code >>> 0 >= 0xc0000000;
}

async function queryApplicationLog(xpath: string): Promise<string> {
  const query = runFile(
    "wevtutil",
    ["qe", "Application", `/q:${xpath}`, "/f:xml", "/rd:true", "/c:50"],
    { encoding: "utf8", timeout: QUERY_TIMEOUT_MS, windowsHide: true },
  );
  // A daemon on its way out reports nothing for an engine that went first.
  query.child.unref();
  return (await query).stdout;
}

function decodeXml(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** The named data of each event in `wevtutil`'s XML. */
function parseEvents(xml: string): EventFields[] {
  return xml
    .split("<Event ")
    .slice(1)
    .map((event) => {
      const fields = new Map<string, string>();
      for (const match of event.matchAll(/<Data Name=['"]([^'"]+)['"]>([^<]*)<\/Data>/g)) {
        fields.set(match[1], decodeXml(match[2]));
      }
      return fields;
    });
}

function reportXPath(reportId: string): string {
  return `*[System[Provider[@Name='Windows Error Reporting'] and EventID=1001] and EventData[Data[@Name='ReportId']='${reportId}']]`;
}

function describeFault(crash: EventFields, report: EventFields | undefined): string[] {
  const module = crash.get("ModuleName") ?? "unknown module";
  const lines = [
    `faulting module: ${module} ${crash.get("ModuleVersion") ?? ""}, offset 0x${crash.get("FaultingOffset") ?? "?"}`,
  ];
  const exception = `exception 0x${(crash.get("ExceptionCode") ?? "?").toUpperCase()}`;
  // A buffer-overrun report's P9 is the exception's first parameter, the fast-fail code.
  const fastFail = report?.get("EventName") === "BEX64" ? report.get("P9") : undefined;
  if (fastFail === undefined) {
    lines.push(exception);
  } else {
    const code = Number.parseInt(fastFail, 16);
    const name = FAST_FAIL_CODES[code];
    lines.push(`${exception}, fast-fail code ${code}${name ? `: ${name}` : ""}`);
  }
  const app = crash.get("AppName");
  if (app && app !== module) lines.push(`process: ${app} ${crash.get("AppVersion") ?? ""}`.trim());
  return lines;
}

function waitPoll(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS).unref());
}

/**
 * What Windows recorded about the engine process `pid` that exited at `exitedAt` with a crash
 * status, as a crash report section. Waits up to 15 seconds after the exit for Windows to file it.
 */
export async function readWindowsErrorReport(input: {
  readonly pid: number;
  readonly exitedAt: number;
  readonly queryEvents?: QueryEvents;
}): Promise<CrashReportSection> {
  const queryEvents = input.queryEvents ?? queryApplicationLog;
  const section = (lines: string[]): CrashReportSection => ({
    title: "windows error report",
    lines,
  });
  const deadline = input.exitedAt + REPORT_WAIT_MS;
  let crash: EventFields | undefined;
  for (;;) {
    let report: EventFields | undefined;
    try {
      crash ??= parseEvents(await queryEvents(CRASH_EVENTS_XPATH)).find(
        (event) => Number.parseInt(event.get("ProcessId") ?? "", 16) === input.pid,
      );
      const reportId = crash?.get("IntegratorReportId") ?? "";
      if (crash && !REPORT_ID.test(reportId)) return section(describeFault(crash, undefined));
      if (crash) report = parseEvents(await queryEvents(reportXPath(reportId)))[0];
    } catch {
      // wevtutil missing, refused or timed out: asking again will not change that.
      return section(["could not read the Windows event log"]);
    }
    if (crash && (report || Date.now() >= deadline)) return section(describeFault(crash, report));
    if (Date.now() >= deadline) return section(["Windows recorded no error report for the engine"]);
    await waitPoll();
  }
}
