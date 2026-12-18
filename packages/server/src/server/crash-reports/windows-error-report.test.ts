import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isWindowsCrashExit, readWindowsErrorReport } from "./windows-error-report.js";

const REPORT_ID = "08c5dbb8-ba0b-4383-beb9-00eb13453601";

// As `wevtutil qe Application /f:xml` prints them, paths and names replaced.
function crashEvent(input: { pid: string; module?: string; reportId?: string }): string {
  const module = input.module ?? "agent-duel-arena.exe";
  return `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Application Error' Guid='{a0e9b465-b939-57d7-b27d-95d8e925ff57}'/><EventID>1000</EventID><TimeCreated SystemTime='2026-12-17T11:58:30.9775829Z'/><Channel>Application</Channel><Computer>pc</Computer></System><EventData><Data Name='AppName'>agent-duel-arena.exe</Data><Data Name='AppVersion'>1.4.4.0</Data><Data Name='AppTimeStamp'>6ad9cc4f</Data><Data Name='ModuleName'>${module}</Data><Data Name='ModuleVersion'>10.0.26100.10248</Data><Data Name='ModuleTimeStamp'>c516c2e3</Data><Data Name='ExceptionCode'>c0000409</Data><Data Name='FaultingOffset'>00000000000a527e</Data><Data Name='ProcessId'>${input.pid}</Data><Data Name='ProcessCreationTime'>0x1dd8e1def276cb6</Data><Data Name='AppPath'>C:\\Users\\someone\\agent-duel-arena.exe</Data><Data Name='ModulePath'>C:\\WINDOWS\\System32\\${module}</Data><Data Name='IntegratorReportId'>${input.reportId ?? REPORT_ID}</Data><Data Name='PackageFullName'></Data><Data Name='PackageRelativeAppId'></Data></EventData></Event>`;
}

function reportEvent(fastFailCode: string): string {
  return `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Windows Error Reporting' Guid='{0ead09bd-2157-539a-8d6d-c87f95b64d70}'/><EventID>1001</EventID><Channel>Application</Channel></System><EventData><Data Name='Bucket'>2019530936173109719</Data><Data Name='BucketType'>5</Data><Data Name='EventName'>BEX64</Data><Data Name='Response'>Not available</Data><Data Name='CabId'>0</Data><Data Name='P1'>agent-duel-arena.exe</Data><Data Name='P2'>1.4.4.0</Data><Data Name='P3'>6ad9cc4f</Data><Data Name='P4'>agent-duel-arena.exe</Data><Data Name='P5'>1.4.4.0</Data><Data Name='P6'>6ad9cc4f</Data><Data Name='P7'>00000000000a527e</Data><Data Name='P8'>c0000409</Data><Data Name='P9'>${fastFailCode}</Data><Data Name='P10'></Data><Data Name='AttachedFiles'>
\\\\?\\C:\\ProgramData\\Microsoft\\Windows\\WER\\Temp\\WER.a2f8bf83.tmp.mdmp</Data><Data Name='StorePath'>\\\\?\\C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportArchive\\AppCrash_agent-duel-arena</Data><Data Name='ReportId'>${REPORT_ID}</Data><Data Name='ReportStatus'>268435456</Data></EventData></Event>`;
}

function eventLog(input: { crashes: string[]; reports: string[] }) {
  const queries: string[] = [];
  const queryEvents = vi.fn(async (xpath: string) => {
    queries.push(xpath);
    return xpath.includes("EventID=1000") ? input.crashes.join("") : input.reports.join("");
  });
  return { queries, queryEvents };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("isWindowsCrashExit", () => {
  test("is an NTSTATUS error on Windows, never a plain exit code or another platform", () => {
    expect(isWindowsCrashExit(3221226505, "win32")).toBe(true);
    expect(isWindowsCrashExit(-1073740791, "win32")).toBe(true);
    expect(isWindowsCrashExit(1, "win32")).toBe(false);
    expect(isWindowsCrashExit(null, "win32")).toBe(false);
    expect(isWindowsCrashExit(3221226505, "darwin")).toBe(false);
  });
});

describe("readWindowsErrorReport", () => {
  test("names the faulting module, offset and fast-fail code of the engine's own crash", async () => {
    const { queryEvents } = eventLog({
      crashes: [crashEvent({ pid: "0x1f40", module: "ucrtbase.dll" }), crashEvent({ pid: "0x2a" })],
      reports: [reportEvent("0000000000000007")],
    });
    const section = await readWindowsErrorReport({ pid: 42, exitedAt: Date.now(), queryEvents });
    expect(section).toEqual({
      title: "windows error report",
      lines: [
        "faulting module: agent-duel-arena.exe 10.0.26100.10248, offset 0x00000000000a527e",
        "exception 0xC0000409, fast-fail code 7: FAST_FAIL_FATAL_APP_EXIT, abort() or std::terminate",
      ],
    });
  });

  test("names the process when the fault is in another module", async () => {
    const { queryEvents } = eventLog({
      crashes: [crashEvent({ pid: "0x2a", module: "ucrtbase.dll" })],
      reports: [reportEvent("0000000000000005")],
    });
    const section = await readWindowsErrorReport({ pid: 42, exitedAt: Date.now(), queryEvents });
    expect(section.lines).toEqual([
      "faulting module: ucrtbase.dll 10.0.26100.10248, offset 0x00000000000a527e",
      "exception 0xC0000409, fast-fail code 5: FAST_FAIL_INVALID_ARG, a C runtime call with an invalid argument such as a closed file descriptor",
      "process: agent-duel-arena.exe 1.4.4.0",
    ]);
  });

  test("waits for Windows to file its report, and settles for the crash event at the deadline", async () => {
    const { queries, queryEvents } = eventLog({
      crashes: [crashEvent({ pid: "0x2a" })],
      reports: [],
    });
    const exitedAt = Date.now();
    const pending = readWindowsErrorReport({ pid: 42, exitedAt, queryEvents });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await pending).lines).toEqual([
      "faulting module: agent-duel-arena.exe 10.0.26100.10248, offset 0x00000000000a527e",
      "exception 0xC0000409",
    ]);
    // The crash event is found once; only the report is asked for again, once a second.
    expect(queries.filter((query) => query.includes("EventID=1000"))).toHaveLength(1);
    expect(queries.filter((query) => query.includes(`'${REPORT_ID}'`))).toHaveLength(16);
  });

  test("says so when Windows recorded nothing for the engine", async () => {
    const { queryEvents } = eventLog({ crashes: [crashEvent({ pid: "0x2b" })], reports: [] });
    const pending = readWindowsErrorReport({ pid: 42, exitedAt: Date.now(), queryEvents });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await pending).lines).toEqual(["Windows recorded no error report for the engine"]);
  });

  test("says so when the event log cannot be read", async () => {
    const queryEvents = vi.fn(async () => {
      throw new Error("spawn wevtutil ENOENT");
    });
    const section = await readWindowsErrorReport({ pid: 42, exitedAt: Date.now(), queryEvents });
    expect(section.lines).toEqual(["could not read the Windows event log"]);
    expect(queryEvents).toHaveBeenCalledTimes(1);
  });

  test("never puts a report id it did not validate into a query", async () => {
    const { queries, queryEvents } = eventLog({
      crashes: [crashEvent({ pid: "0x2a", reportId: "x' or '1'='1" })],
      reports: [reportEvent("0000000000000007")],
    });
    const section = await readWindowsErrorReport({ pid: 42, exitedAt: Date.now(), queryEvents });
    expect(queries).toHaveLength(1);
    expect(section.lines).toEqual([
      "faulting module: agent-duel-arena.exe 10.0.26100.10248, offset 0x00000000000a527e",
      "exception 0xC0000409",
    ]);
  });
});
