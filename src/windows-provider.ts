import { dlopen, ptr } from "bun:ffi";

let api: ReturnType<typeof loadKernel> | undefined;
function loadKernel() {
  return dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
    OpenJobObjectW: { args: ["u32", "i32", "ptr"], returns: "u64" },
    AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
    GetCurrentProcess: { args: [], returns: "u64" },
    SetInformationJobObject: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
    QueryInformationJobObject: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    TerminateJobObject: { args: ["u64", "u32"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  }).symbols;
}

const BASIC_ACCOUNTING_INFORMATION = 1;
const EXTENDED_LIMIT_INFORMATION = 9;
const KILL_ON_JOB_CLOSE = 0x2000;
const ASSIGN_PROCESS = 1;

function kernel() { return api ??= loadKernel(); }
function check(result: number | bigint, operation: string) {
  if (!result) throw new Error(`${operation} failed (Windows error ${kernel().GetLastError()}).`);
}
const wide = (text: string) => Buffer.from(text + "\0", "utf16le");

export function createWindowsProviderJob(name: string) {
  const win = kernel();
  const handle = win.CreateJobObjectW(null, ptr(wide(name)));
  check(handle, "Create provider job");
  try {
    if (process.arch !== "x64" && process.arch !== "arm64") throw new Error("Provider jobs require 64-bit Windows.");
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows.
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(KILL_ON_JOB_CLOSE, 16);
    check(win.SetInformationJobObject(handle, EXTENDED_LIMIT_INFORMATION, ptr(limits), limits.length), "Set provider job limits");
  } catch (error) {
    win.CloseHandle(handle);
    throw error;
  }
  let closed = false;
  return {
    close() {
      if (!closed) {
        check(win.CloseHandle(handle), "Close provider job");
        closed = true;
      }
    },
    async terminate() {
      if (closed) return;
      const deadline = performance.now() + 5000;
      const accounting = Buffer.alloc(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
      const active = () => {
        check(win.QueryInformationJobObject(handle, BASIC_ACCOUNTING_INFORMATION, ptr(accounting), accounting.length, null), "Query provider job");
        return accounting.readUInt32LE(40); // ActiveProcesses includes descendants after the leader exits.
      };
      if (!active()) return this.close();
      const terminated = win.TerminateJobObject(handle, 1);
      if (!terminated && active()) throw new Error("Could not terminate the remaining processes in the Windows provider job.");
      do {
        if (!active()) return this.close();
        await Bun.sleep(25);
      } while (performance.now() < deadline);
      throw new Error("Windows did not confirm that every process in the provider job exited.");
    },
  };
}

// The launcher joins before it can start any provider code. Child processes inherit this job.
if (import.meta.main) {
  const [name, ...command] = process.argv.slice(2);
  const win = kernel();
  const job = win.OpenJobObjectW(ASSIGN_PROCESS, 0, ptr(wide(name)));
  check(job, "Open provider job");
  try { check(win.AssignProcessToJobObject(job, win.GetCurrentProcess()), "Join provider job"); }
  finally { check(win.CloseHandle(job), "Release launcher job handle"); }
  const provider = Bun.spawn(command, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  process.exit(await provider.exited);
}
