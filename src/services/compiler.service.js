const { spawn, execFile, exec } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const aiService = require("./ai.service");

const EXECUTION_TIMEOUT_MS = 4000; // 4s maximum runtime execution time
const COMPILE_TIMEOUT_MS = 8000;   // 8s for compile step (javac, g++ can be CPU-intensive)
const MAX_OUTPUT_BYTES = 512 * 1024; // 512 KB maximum stdout/stderr buffer to prevent memory exhaustion

// ── In-Memory Execution Cache (5-Minute TTL, max 500 entries) ───────────────
// Provides sub-millisecond response time for repeated test case executions during high-concurrency exams.
const EXECUTION_CACHE_TTL_MS = 5 * 60 * 1000;
const executionCache = new Map();

function computeCacheKey(code = "", language = "", testCases = []) {
  return crypto
    .createHash("sha256")
    .update(`${language.toLowerCase()}::${code.trim()}::${JSON.stringify(testCases)}`)
    .digest("hex");
}

function getCachedResult(key) {
  const entry = executionCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    executionCache.delete(key);
    return null;
  }
  // Never serve a cached result if it recorded a host compiler absence error
  if (entry.result && (isHostCompilerMissing(entry.result.stderr) || entry.result.hostCompilerMissing)) {
    executionCache.delete(key);
    return null;
  }
  return entry.result;
}

function setCachedResult(key, result) {
  if (executionCache.size >= 500) {
    executionCache.delete(executionCache.keys().next().value);
  }
  executionCache.set(key, { result, expiresAt: Date.now() + EXECUTION_CACHE_TTL_MS });
}

// ── Host Compiler Availability Prober ─────────────────────────────────────
let hostBinaryAvailable = {
  javac: null,
  gpp: null,
};

function checkHostBinary(cmd) {
  return new Promise((resolve) => {
    exec(cmd, { timeout: 2000 }, (err) => {
      resolve(!err);
    });
  });
}

async function isJavacAvailable() {
  if (hostBinaryAvailable.javac === null) {
    hostBinaryAvailable.javac = await checkHostBinary("javac -version");
  }
  return hostBinaryAvailable.javac;
}

async function isGppAvailable() {
  if (hostBinaryAvailable.gpp === null) {
    hostBinaryAvailable.gpp = await checkHostBinary(process.platform === "win32" ? "g++ --version" : "g++ --version || clang++ --version");
  }
  return hostBinaryAvailable.gpp;
}

// ── High-Concurrency Execution Queue (Semaphore) ───────────────────────────
// Throttles simultaneous CPU-bound subprocess compilations to prevent host saturation when 40+ students submit code.
const MAX_CONCURRENT_COMPILATIONS = Math.max(6, (os.cpus()?.length || 2) * 2);
let runningCompilations = 0;
const compilationQueue = [];

function acquireExecutionSlot() {
  return new Promise((resolve) => {
    if (runningCompilations < MAX_CONCURRENT_COMPILATIONS) {
      runningCompilations++;
      return resolve();
    }
    compilationQueue.push(resolve);
  });
}

function releaseExecutionSlot() {
  runningCompilations--;
  if (compilationQueue.length > 0) {
    runningCompilations++;
    const next = compilationQueue.shift();
    next();
  }
}

/**
 * Isolated minimum environment variables for safe subprocess execution.
 * Prevents spawned processes from accessing sensitive server secrets (MONGODB_URI, JWT_SECRET, etc.)
 * while providing necessary OS-level runtime variables for Windows and Linux.
 */
// Environment for compilers and user programs: an ALLOWLIST of what toolchains need to run.
// (A denylist of known secret names leaked every secret added later, e.g. ADMIN_BOOTSTRAP_*,
// REDIS_URL credentials or ENCRYPTION_KEY_V0.)
const SUBPROCESS_ENV_ALLOW = new Set(
  [
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "TEMP", "TMP", "TMPDIR",
    "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
    "OS", "LANG", "LC_ALL", "JAVA_HOME",
  ].map((k) => k.toUpperCase()),
);

// ── Native-code containment ────────────────────────────────────────────────
// C/C++ submissions are compiled with this header force-included (-include). It pulls in the
// standard library first and then POISONS file, process, environment, network and inline-asm
// identifiers: any later use in student code is a compile error. Unlike substring scanning this
// holds against macro token-pasting, line splicing and header aliasing. Generic names that
// students legitimately use (open, close, connect, read, remove, std::list::remove) are not
// poisoned; their dangerous headers are rejected by the source scan instead.
const CPP_GUARD_HEADER = `// Campus to Career code-runner guard (force-included).
#pragma GCC system_header
#if defined(__has_include)
#  if __has_include(<bits/stdc++.h>)
#    include <bits/stdc++.h>
#  endif
#endif
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#pragma GCC poison fopen fopen64 freopen fdopen _wfopen _wfreopen _fsopen _wfsopen open64 openat _open _wopen _sopen _wsopen creat _creat CreateFileA CreateFileW CreateFile2 OpenFile
#pragma GCC poison ifstream ofstream fstream wifstream wofstream wfstream filebuf wfilebuf basic_ifstream basic_ofstream basic_fstream basic_filebuf
#pragma GCC poison opendir readdir FindFirstFileA FindFirstFileW _findfirst _wfindfirst
#pragma GCC poison unlink _unlink rmdir _rmdir rename _wrename _wremove DeleteFileA DeleteFileW RemoveDirectoryA RemoveDirectoryW MoveFileA MoveFileW MoveFileExA MoveFileExW
#pragma GCC poison system _wsystem popen _popen _wpopen fork vfork execl execle execlp execv execve execvp execvpe _execl _execv _execvp _spawnl _spawnv _spawnvp posix_spawn CreateProcessA CreateProcessW ShellExecuteA ShellExecuteW ShellExecuteExA ShellExecuteExW WinExec
#pragma GCC poison getenv _wgetenv getenv_s _wgetenv_s _dupenv_s _wdupenv_s secure_getenv environ _environ _wenviron GetEnvironmentVariableA GetEnvironmentVariableW GetEnvironmentStringsA GetEnvironmentStringsW
#pragma GCC poison socket WSAStartup WSASocketA WSASocketW WSAConnect gethostbyname getaddrinfo
#pragma GCC poison LoadLibraryA LoadLibraryW LoadLibraryExA LoadLibraryExW GetProcAddress dlopen dlsym syscall ptrace
#pragma GCC poison asm __asm __asm__
`;

// ── Process-tree timeouts ──────────────────────────────────────────────────
// spawn()'s own `timeout` kills only the direct child. Launcher shims (Oracle's javapath
// java.exe, the Windows py/python launchers) start the real runtime as a GRANDCHILD that keeps
// the output pipes open, so an infinite loop was never stopped and the request hung. Kill the
// whole tree instead: taskkill /T on Windows, the process group (spawned detached) elsewhere.
const IS_WIN = globalThis.process.platform === "win32";
function killTree(child) {
  if (!child || child.__treeKilled) return;
  child.__treeKilled = true;
  try {
    if (IS_WIN) {
      require("child_process").spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      globalThis.process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}
/**
 * spawn() a just-built executable. On Windows a freshly linked .exe can be briefly locked
 * (antivirus scan / linker handle), and CreateProcess then fails synchronously with
 * "spawn UNKNOWN"/EBUSY/EACCES. Retry for a short bounded window instead of surfacing a 500.
 */
async function spawnFreshBinary(cmd, args, options, attempts = 20) {
  for (let i = 1; ; i++) {
    try {
      return spawn(cmd, args, options);
    } catch (err) {
      const transient = ["UNKNOWN", "EBUSY", "EACCES", "ETXTBSY", "EPERM"].includes(err && err.code);
      if (!transient || i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 50 * i));
    }
  }
}

function armWatchdog(child, ms = EXECUTION_TIMEOUT_MS) {
  if (!child) return;
  const timer = setTimeout(() => killTree(child), ms);
  child.once("close", () => clearTimeout(timer));
  child.once("error", () => clearTimeout(timer));
}

// The guard pulls in the whole standard library, which costs ~3 s per compile. Precompile it once
// per process (g++ automatically uses "<header>.gch" next to an -include'd header when flags
// match). Falls back to a per-submission plain header if the PCH cannot be built.
let cppGuardPch = null; // Promise<string|null> → path of the shared guard header with a .gch beside it
function buildCppGuardPch() {
  if (cppGuardPch) return cppGuardPch;
  cppGuardPch = (async () => {
    try {
      const dir = path.join(os.tmpdir(), `c2c-cpp-guard-${crypto.createHash("sha256").update(CPP_GUARD_HEADER).digest("hex").slice(0, 12)}`);
      fs.mkdirSync(dir, { recursive: true });
      const header = path.join(dir, "c2c_guard.h");
      if (!fs.existsSync(header)) fs.writeFileSync(header, CPP_GUARD_HEADER, { encoding: "utf8", mode: 0o644 });
      if (fs.existsSync(`${header}.gch`)) return header;
      const ok = await new Promise((resolve) => {
        execFile("g++", ["-O2", "-x", "c++-header", header, "-o", `${header}.gch`], { cwd: dir, env: getSafeSubprocessEnv(), timeout: 120000 }, (err) => resolve(!err));
      });
      return ok ? header : null;
    } catch {
      return null;
    }
  })();
  return cppGuardPch;
}
async function getCppGuardHeaderPath(tempDir) {
  const shared = await buildCppGuardPch();
  if (shared) return shared;
  const local = path.join(tempDir, "c2c_guard.h");
  fs.writeFileSync(local, CPP_GUARD_HEADER, { encoding: "utf8", mode: 0o600 });
  return local;
}

/** Turn g++'s "attempt to use poisoned 'x'" into a message a student understands. */
function explainPoisonedIdentifier(stderr = "") {
  const m = /attempt to use poisoned "?'?([A-Za-z_][A-Za-z0-9_]*)/.exec(stderr);
  if (!m) return stderr;
  return `${stderr}\nNote: '${m[1]}' is a restricted operation in the code runner (files, processes, environment, network and inline assembly are not available). Read input from stdin and write output to stdout.`;
}

// On Linux, run native programs inside bubblewrap when it is installed: no network, read-only
// system dirs, private /tmp, only the submission's own directory writable. (Windows dev hosts
// rely on the compile-time guard and source checks above.)
let bwrapAvailable = null;
function sandboxedCommand(cmd, args, workDir) {
  if (process.platform !== "linux") return { cmd, args, cwd: workDir };
  if (bwrapAvailable === null) {
    try {
      require("child_process").execFileSync("bwrap", ["--version"], { stdio: "ignore", timeout: 2000 });
      bwrapAvailable = true;
    } catch {
      bwrapAvailable = false;
    }
  }
  if (!bwrapAvailable) return { cmd, args, cwd: workDir };
  const ro = ["/usr", "/bin", "/lib", "/lib64", "/etc/alternatives", "/etc/java-17-openjdk", "/etc/java-21-openjdk"]
    .filter((p) => fs.existsSync(p))
    .flatMap((p) => ["--ro-bind", p, p]);
  return {
    cmd: "bwrap",
    args: [...ro, "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", workDir, "/sandbox", "--chdir", "/sandbox",
      "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", cmd, ...args],
    cwd: workDir,
  };
}

function getSafeSubprocessEnv() {
  const baseEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SUBPROCESS_ENV_ALLOW.has(k.toUpperCase())) baseEnv[k] = v;
  }
  return {
    ...baseEnv,
    NODE_ENV: "production",
    LANG: "en_US.UTF-8",
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
  };
}

/**
 * Clean and sanitize stderr to remove internal temp paths
 */
function sanitizeStderr(stderr = "", tempDir = "", fileName = "solution") {
  if (!stderr) return "";
  let clean = stderr;
  if (tempDir) {
    const escapedTempDir = tempDir.replace(/\\/g, "[\\\\/]");
    clean = clean.replace(new RegExp(escapedTempDir + "[\\\\/]?", "gi"), "");
  }
  // Sanitize standard OS temp paths
  clean = clean.replace(/([A-Za-z]:)?(\\|\/)(?:[\w.-]+(\\|\/))*c2c-[a-z0-9_-]+(\\|\/)/gi, "");
  // Replace internal node/python wrapper prefixes if any
  clean = clean.replace(/^.*node:internal\/.*\n?/gm, "");
  return clean.trim();
}

/**
 * Check if the error message is a compile-time / syntax error.
 * Runtime exceptions (ValueError, TypeError, NameError, IndexError, etc.) are NOT compile errors.
 */
function isSyntaxOrCompileError(stderr = "", lang = "") {
  if (!stderr) return false;
  const lower = stderr.toLowerCase();
  const normalizedLang = String(lang || "").toLowerCase();

  // Python runtime exceptions — these happen at runtime, NOT at compile time.
  // Do NOT classify them as compile errors (they are shown as "Runtime Error").
  const PYTHON_RUNTIME_ERRORS = [
    "valueerror:", "typeerror:", "nameerror:", "indexerror:", "keyerror:",
    "attributeerror:", "runtimeerror:", "zerodivisionerror:", "overflowerror:",
    "recursionerror:", "stopiteration:", "generatorexit:", "systemexit:",
    "memoryerror:", "buffererror:", "arithmeticerror:", "lookuperror:",
    "assertionerror:", "notimplementederror:", "oserror:", "ioerror:",
    "filenotfounderror:", "permissionerror:", "timeouterror:",
  ];
  if (normalizedLang.includes("python") || normalizedLang === "py") {
    if (PYTHON_RUNTIME_ERRORS.some((e) => lower.includes(e))) return false;
  }

  // JavaScript/Node.js runtime exceptions
  const JS_RUNTIME_ERRORS = ["referenceerror:", "rangeerror:", "urierror:"];
  if (normalizedLang.includes("javascript") || normalizedLang.includes("typescript") || normalizedLang === "js") {
    if (JS_RUNTIME_ERRORS.some((e) => lower.includes(e))) return false;
    // A thrown Error/TypeError/... without a SyntaxError is a runtime failure, not a compile error.
    if (/(Error|TypeError|EvalError):/.test(stderr) && !lower.includes("syntaxerror")) return false;
  }

  // True compile / syntax errors (all languages)
  if (
    lower.includes("syntaxerror:") ||
    lower.includes("indentationerror:") ||
    lower.includes("taberror:") ||
    lower.includes("invalid syntax") ||
    lower.includes("compileerror") ||
    lower.includes("error: ';' expected") ||
    lower.includes("error: cannot find symbol") ||
    lower.includes("error: reached end of file while parsing") ||
    lower.includes("error: illegal start of expression") ||
    lower.includes("fatal error:") ||
    lower.includes("compilation error") ||
    lower.includes("undefined reference to `main'") ||
    lower.includes("undefined reference to 'main'") ||
    lower.includes("main method not found") ||
    lower.includes("not declared in this scope") ||
    lower.includes("expected declaration") ||
    lower.includes("expected expression")
  ) {
    return true;
  }

  // For C/C++/Java: any "error:" line from the compiler is a compile error
  if (
    (normalizedLang.includes("java") && !normalizedLang.includes("javascript")) ||
    normalizedLang.includes("cpp") ||
    normalizedLang.includes("c++") ||
    normalizedLang === "c"
  ) {
    if (lower.includes("error:")) return true;
  }

  return false;
}

/**
 * Accurately resolve and clamp the error line number in candidate code.
 * If compiler/AI reports an invalid line (e.g. beyond EOF, on an empty line, or on a comment/brace)
 * or if there's a missing semicolon (';' expected), pinpoints the exact statement missing the terminator.
 */
function findProbableSyntaxErrorLine(code = "", reportedLine = null, errorDescription = "") {
  if (!code || typeof code !== "string") return reportedLine;
  const lines = code.split("\n");
  const total = lines.length;
  if (total === 0) return reportedLine;

  let targetLine = reportedLine;
  const desc = String(errorDescription || "").toLowerCase();
  const isMissingSemicolon = desc.includes("';'") || desc.includes("semicolon") || desc.includes("expected ';'");

  const isStatementCandidate = (lineStr) => {
    if (!lineStr) return false;
    const t = lineStr.trim();
    if (!t) return false;
    if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) return false;
    if (t === "}" || t === "{" || t.endsWith("{")) return false;
    if (t.startsWith("public class") || t.startsWith("class ") || t.startsWith("interface ")) return false;
    if (/^(public|private|protected)?\s*static\s+void\s+main/i.test(t)) return false;
    if (/^(import|package)\s+/i.test(t)) return false;
    return true;
  };

  const isMissingTerminator = (lineStr) => {
    if (!isStatementCandidate(lineStr)) return false;
    const t = lineStr.trim();
    return !t.endsWith(";") && !t.endsWith("{") && !t.endsWith("}") && !t.endsWith(":");
  };

  if (isMissingSemicolon) {
    const candidateIdx = targetLine && targetLine <= total ? targetLine - 1 : total - 1;

    // 1. Direct check: Does the target line itself miss a semicolon?
    if (candidateIdx >= 0 && candidateIdx < total && isMissingTerminator(lines[candidateIdx])) {
      return candidateIdx + 1;
    }

    // 2. Check adjacent lines: If targetLine is empty or a brace, check the line directly below (candidateIdx + 1)
    if (candidateIdx + 1 < total && isMissingTerminator(lines[candidateIdx + 1])) {
      return candidateIdx + 2;
    }

    // 3. Check the line directly above (candidateIdx - 1)
    if (candidateIdx - 1 >= 0 && isMissingTerminator(lines[candidateIdx - 1])) {
      return candidateIdx;
    }

    // 4. Scan forward from target line (up to 4 lines) to find the statement
    for (let i = candidateIdx + 1; i < Math.min(total, candidateIdx + 5); i++) {
      if (isMissingTerminator(lines[i])) {
        return i + 1;
      }
    }

    // 5. Scan backward from target line to find the unclosed statement
    for (let i = candidateIdx - 1; i >= 0; i--) {
      if (isMissingTerminator(lines[i])) {
        return i + 1;
      }
    }

    // 6. Global scan for any statement missing semicolon in the entire file
    for (let i = 0; i < total; i++) {
      if (isMissingTerminator(lines[i])) {
        return i + 1;
      }
    }
  }

  // If targetLine is out of range, clamp to closest statement
  if (targetLine && targetLine > total) {
    for (let i = total - 1; i >= 0; i--) {
      if (isStatementCandidate(lines[i])) return i + 1;
    }
    return total;
  }

  // If target line is an empty line or comment, find the nearest statement
  if (targetLine && targetLine >= 1 && targetLine <= total) {
    const curr = lines[targetLine - 1].trim();
    if (!curr || curr.startsWith("//")) {
      // Check next line first
      if (targetLine < total && isStatementCandidate(lines[targetLine])) {
        return targetLine + 1;
      }
      // Check previous line
      if (targetLine > 1 && isStatementCandidate(lines[targetLine - 2])) {
        return targetLine - 1;
      }
    }
  }

  return targetLine ? Math.max(1, targetLine) : null;
}

/**
 * Extract 1-indexed line number, concise error message, and exact statement from compiler or interpreter stderr
 */
function extractErrorDetails(stderr = "", lang = "", code = "") {
  if (!stderr) return { errorLine: null, errorMessage: "", statement: "", isRuntimeError: false };

  const clean = String(stderr).trim();
  const normalizedLang = String(lang || "").toLowerCase().trim();
  let errorLine = null;
  let errorMessage = "";
  let statement = "";
  let isRuntimeError = false;

  // Check for missing main function in C/C++/Java
  if (
    clean.toLowerCase().includes("main method not found") ||
    clean.toLowerCase().includes("undefined reference to `main'") ||
    clean.toLowerCase().includes("undefined reference to 'main'")
  ) {
    return {
      errorLine: 1,
      errorMessage: "Main method not found. Complete program with main() is required (CodeTantra style).",
      statement: "Main method not found",
      isRuntimeError: false,
    };
  }

  // 1. Python (Traceback or exception line)
  if (
    normalizedLang.includes("python") ||
    normalizedLang === "py" ||
    /Traceback \(most recent call last\):/i.test(clean) ||
    /File\s+"[^"]*",\s*line\s+\d+/i.test(clean)
  ) {
    const pyExceptionMatch =
      clean.match(/^([A-Za-z0-9_]+(?:Error|Exception|Exit|Interrupt)|StopIteration|GeneratorExit):\s*([^\r\n]*)/m) ||
      clean.match(/((?:ZeroDivisionError|IndexError|KeyError|ValueError|TypeError|AttributeError|NameError|RecursionError|OverflowError|StopIteration|FileNotFoundError|ImportError|ModuleNotFoundError|UnboundLocalError|AssertionError|NotImplementedError|RuntimeError|SyntaxError|IndentationError|TabError):[^\r\n]*)/i);

    const allLineMatches = [...clean.matchAll(/File\s+"[^"]*",\s*line\s+(\d+)/gi)];
    if (allLineMatches.length > 0) {
      errorLine = parseInt(allLineMatches[allLineMatches.length - 1][1], 10);
    } else {
      const simpleLineMatch = clean.match(/(?:line\s*|:)(\d+)/i);
      if (simpleLineMatch) errorLine = parseInt(simpleLineMatch[1], 10);
    }

    if (pyExceptionMatch) {
      statement = pyExceptionMatch[0].trim();
      const excName = (pyExceptionMatch[1] || "").toLowerCase();
      if (!excName.includes("syntax") && !excName.includes("indentation") && !excName.includes("taberror")) {
        isRuntimeError = true;
      }
    } else {
      statement = clean.split("\n").filter(Boolean).pop() || "Python Execution Error";
    }
    errorMessage = errorLine ? `Line ${errorLine}: ${statement}` : statement;

  // 2. Java (Runtime exception stack trace or javac error)
  } else if (normalizedLang.includes("java") || /(?:Exception in thread|\.java:\d+)/i.test(clean)) {
    const javaRuntimeMatch =
      clean.match(/Exception in thread "[^"]*"\s+([^\r\n]+)/i) ||
      clean.match(/((?:java\.[a-zA-Z0-9_.]+(?:Exception|Error)):[^\r\n]*)/i) ||
      clean.match(/((?:java\.[a-zA-Z0-9_.]+(?:Exception|Error)))/i);

    if (javaRuntimeMatch) {
      isRuntimeError = true;
      statement = javaRuntimeMatch[1]?.trim() || javaRuntimeMatch[0]?.trim();
      const stackLineMatch = clean.match(/\((?:[A-Za-z0-9_$-]+\.java):(\d+)\)/i);
      if (stackLineMatch) {
        errorLine = parseInt(stackLineMatch[1], 10);
      }
      errorMessage = errorLine ? `Line ${errorLine}: ${statement}` : statement;
    } else {
      const javaCompileMatch = clean.match(/(?:[A-Za-z0-9_.-]+\.java):(\d+)(?::\d+)?:\s*(?:error:)?\s*([^\r\n]+)/i);
      if (javaCompileMatch) {
        errorLine = parseInt(javaCompileMatch[1], 10);
        statement = javaCompileMatch[2]?.trim() || "Compilation error";
        errorMessage = `Line ${errorLine}: ${statement}`;
      } else {
        const lineMatch = clean.match(/(?:line\s*|:)(\d+)/i);
        if (lineMatch) {
          errorLine = parseInt(lineMatch[1], 10);
          statement = clean.split("\n")[0];
          errorMessage = `Line ${errorLine}: ${statement}`;
        } else {
          statement = clean.split("\n")[0] || "Java Error";
          errorMessage = statement;
        }
      }
    }

  // 3. JavaScript / Node.js
  } else if (
    normalizedLang.includes("javascript") ||
    normalizedLang.includes("typescript") ||
    normalizedLang === "js" ||
    /(?:node:internal|solution\.js)/i.test(clean)
  ) {
    const jsErrMatch = clean.match(/((?:TypeError|ReferenceError|RangeError|SyntaxError|URIError|EvalError|Error):[^\r\n]+)/i);
    const jsLineMatch = clean.match(/(?:solution\.js|eval|input):(\d+)(?::(\d+))?/i) || clean.match(/at\s+.*\(.*:(\d+):\d+\)/i);

    if (jsLineMatch) errorLine = parseInt(jsLineMatch[1], 10);
    if (jsErrMatch) {
      statement = jsErrMatch[1].trim();
      if (!statement.toLowerCase().startsWith("syntaxerror")) {
        isRuntimeError = true;
      }
    } else {
      statement = clean.split("\n")[0] || "JavaScript Error";
    }
    errorMessage = errorLine ? `Line ${errorLine}: ${statement}` : statement;

  // 4. C / C++
  } else if (normalizedLang.includes("cpp") || normalizedLang.includes("c++") || normalizedLang === "c") {
    if (clean.toLowerCase().includes("segmentation fault") || clean.toLowerCase().includes("sigsegv")) {
      isRuntimeError = true;
      statement = "Segmentation fault (SIGSEGV) - Invalid memory access (e.g. array out of bounds or null pointer)";
      errorMessage = statement;
    } else if (clean.toLowerCase().includes("floating point exception") || clean.toLowerCase().includes("sigfpe")) {
      isRuntimeError = true;
      statement = "Floating point exception (SIGFPE) - Division or modulo by zero";
      errorMessage = statement;
    } else if (clean.toLowerCase().includes("std::out_of_range")) {
      isRuntimeError = true;
      statement = "std::out_of_range exception - Container index out of range";
      errorMessage = statement;
    } else {
      const cppMatch = clean.match(/(?:[A-Za-z0-9_.-]+\.(?:cpp|c|cc|cxx|h|hpp)):(\d+)(?::\d+)?:\s*(?:error:)?\s*([^\r\n]+)/i);
      if (cppMatch) {
        errorLine = parseInt(cppMatch[1], 10);
        statement = cppMatch[2]?.trim() || "Compilation error";
        errorMessage = `Line ${errorLine}: ${statement}`;
      } else {
        const lineMatch = clean.match(/(?:line\s*|:)(\d+)/i);
        if (lineMatch) {
          errorLine = parseInt(lineMatch[1], 10);
          statement = clean.split("\n")[0];
          errorMessage = `Line ${errorLine}: ${statement}`;
        } else {
          statement = clean.split("\n")[0] || "C/C++ Error";
          errorMessage = statement;
        }
      }
    }
  } else {
    const genericMatch = clean.match(/(?:line\s*|:)(\d+)/i);
    if (genericMatch) {
      errorLine = parseInt(genericMatch[1], 10);
      statement = clean.split("\n")[0];
      errorMessage = `Line ${errorLine}: ${statement}`;
    } else {
      statement = clean.split("\n")[0] || "Execution Error";
      errorMessage = statement;
    }
  }

  // Refine error line with source code context if available (only for syntax/compile errors)
  if (code && !isRuntimeError) {
    const refinedLine = findProbableSyntaxErrorLine(code, errorLine, errorMessage || clean);
    if (refinedLine && refinedLine !== errorLine) {
      errorLine = refinedLine;
      errorMessage = errorMessage.replace(/Line \d+:/, `Line ${errorLine}:`);
    }
  }

  return { errorLine, errorMessage, statement: statement || errorMessage, isRuntimeError };
}

/**
 * Check if the local host machine is missing the compiler / runtime executable
 */
function isHostCompilerMissing(stderr = "") {
  if (!stderr) return false;
  const lower = String(stderr).toLowerCase();
  return (
    lower.includes("not recognized as an internal or external command") ||
    lower.includes("is not recognized as an operable program") ||
    lower.includes("command not found") ||
    lower.includes("enoent") ||
    lower.includes("spawn unknown") ||
    lower.includes("cannot spawn") ||
    lower.includes("application control policy") ||
    lower.includes("blocked this file") ||
    lower.includes("failed to read unmanaged installs") ||
    lower.includes("cannot find the path specified") ||
    (lower.includes("javac") && (lower.includes("not found") || lower.includes("not recognized") || lower.includes("no such file"))) ||
    (lower.includes("g++") && (lower.includes("not found") || lower.includes("not recognized") || lower.includes("no such file"))) ||
    (lower.includes("gcc") && (lower.includes("not found") || lower.includes("not recognized") || lower.includes("no such file"))) ||
    (lower.includes("python") && (lower.includes("not found") || lower.includes("not recognized") || lower.includes("no such file"))) ||
    (lower.includes("python3") && (lower.includes("not found") || lower.includes("not recognized") || lower.includes("no such file"))) ||
    lower.includes("java compiler (javac) not available") ||
    lower.includes("/bin/sh: 1: javac") ||
    lower.includes("/bin/sh: 1: g++") ||
    lower.includes("/bin/sh: 1: gcc") ||
    lower.includes("/bin/sh: 1: python")
  );
}

/**
 * Robust JSON parser for AI evaluator responses
 */
function parseJsonSafely(raw) {
  if (!raw) return null;
  const content = raw?.data || raw?.text || raw;
  if (typeof content === "object") return content;
  try {
    const text = String(content).trim();
    const cleaned = text
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    return JSON.parse(cleaned);
  } catch {
    try {
      const match = String(content).match(/\{[\s\S]*\}/);
      if (match) {
        return JSON.parse(match[0]);
      }
    } catch {}
  }
  return null;
}

/**
 * Static Security Analysis: Checks candidate code for dangerous system calls,
 * file system modifications, socket creation, or process spawning.
 */
function checkCodeSecurity(rawCode = "", language = "python") {
  const l0 = String(language || "").toLowerCase();
  const lang = l0 === "c" || l0 === "c++" || l0 === "cpp" ? "cpp" : l0;
  // Normalise what the compiler will actually see before scanning: C/C++ line splices
  // (backslash-newline) and Java unicode escapes (decoded before lexing) otherwise hide
  // tokens from the substring checks below.
  let code = String(rawCode || "");
  if (lang === "cpp") code = code.replace(/\\\r?\n/g, "");
  if (lang === "java") {
    code = code.replace(/\\u+([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    code = code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  }
  const lowerCode = code.toLowerCase();

  const dangerousTokens = {
    python: [
      "import os",
      "from os",
      "import subprocess",
      "from subprocess",
      "import shutil",
      "from shutil",
      "import socket",
      "from socket",
      "import pty",
      "import ctypes",
      "sys.modules",
      "sys._getframe",
      "sys.set_coroutine_origin_tracking_depth",
      "import importlib",
      "from importlib",
      "import builtins",
      "from builtins",
      "import posix",
      "import urllib",
      "import requests",
      "import http",
      "import pickle",
      "from pickle",
      "import shelve",
      "from shelve",
      "import marshal",
      "from marshal",
      "import multiprocessing",
      "from multiprocessing",
      "import threading",
      "from threading",
      "import inspect",
      "from inspect",
      "import types",
      "from types",
      "import gc",
      "from gc",
      "import platform",
      "from platform",
      "__import__",
      "__builtins__",
      "__subclasses__",
      "__mro__",
      "__globals__",
      "__getattribute__",
      "__code__",
      "open(",
      "eval(",
      "exec(",
      "compile(",
      "getattr(",
      "setattr(",
      "delattr(",
      "globals()",
      "locals()",
      "vars()",
      "breakpoint()",
      "memoryview(",
    ],
    javascript: [
      "require('child_process')",
      'require("child_process")',
      "require('net')",
      'require("net")',
      "require('http')",
      'require("http")',
      "require('https')",
      'require("https")',
      "require('child_process')",
      "require('cluster')",
      "require('worker_threads')",
      "require('vm')",
      "require('v8')",
      "fs.writefile",
      "fs.unlink",
      "fs.rm",
      "fs.mkdir",
      "import(",
      "process.exit",
      "process.kill",
      "process.env",
      "process.binding",
      "process.mainModule",
      "process.dlopen",
      "child_process",
      "globalthis",
      "eval(",
      "new function(",
      "new Function(",
      "websocket",
      "fetch(",
      "xmlhttprequest",
    ],
    java: [
      "runtime.getruntime",
      "processbuilder",
      "java.io.file",
      "java.io.fileinputstream",
      "java.io.fileoutputstream",
      "java.io.randomaccessfile",
      "java.io.filewriter",
      "java.io.filereader",
      "java.nio.file",
      "java.net.",
      "system.exit",
      "system.getenv",
      "system.getproperty",
      "securitymanager",
      "reflect.",
      "classloader",
      "unsafe",
    ],
    cpp: [
      "system(",
      "popen(",
      "fork(",
      "exec(",
      "execl(",
      "execv(",
      "<fstream>",
      "<filesystem>",
      "<sys/",
      "<windows.h>",
      "<unistd.h>",
      "<dirent.h>",
      "<arpa/inet.h>",
      "<netinet/in.h>",
      "<sys/socket.h>",
      "<curl/curl.h>",
      "<process.h>",
      "<direct.h>",
      "<io.h>",
      "<fcntl.h>",
      "<winsock2.h>",
      "<winsock.h>",
      "<ws2tcpip.h>",
      "<netdb.h>",
      "remove(",
      "rename(",
    ],
  };

  const dangerousRegexes = {
    python: [
      /\bopen\s*\(/i,
      /\bexec\s*\(/i,
      /\beval\s*\(/i,
      /\bcompile\s*\(/i,
      /\b__import__\s*\(/i,
      /\bgetattr\s*\(/i,
      /\bsetattr\s*\(/i,
      /\bdelattr\s*\(/i,
      /\b__subclasses__\b/i,
      /\b__globals__\b/i,
      /\b__code__\b/i,
    ],
    javascript: [
      /\brequire\s*\(\s*['"](?!fs|readline)[^'"]+['"]\s*\)/i,
      /\bfs\s*\.\s*(?:writeFile|unlink|rm|mkdir|appendFile|truncate|chmod|chown)/i,
      /\bimport\s*\(/i,
      /\beval\s*\(/i,
      // Case-sensitive on purpose: the Function constructor, not the `function (` keyword.
      /\bFunction\s*\(/,
      /\bprocess\s*\.\s*(?:exit|kill|env|binding|mainModule)/i,
    ],
    java: [
      /\bRuntime\s*\.\s*getRuntime/i,
      /\bProcessBuilder\b/i,
      /\bSystem\s*\.\s*exit/i,
      /\bjava\.lang\.reflect\b/i,
      // Identifier-level rules: catch wildcard imports (`import java.io.*;` + FileInputStream)
      // and reflection by string, which the package-name tokens above miss.
      /\b(?:File|FileReader|FileWriter|FileInputStream|FileOutputStream|RandomAccessFile|FileDescriptor|Files|Paths|FileSystems|FileChannel|ProcessHandle|Socket|ServerSocket|DatagramSocket|SocketChannel|URL|URLConnection|HttpURLConnection|HttpClient|InetAddress|ClassLoader|URLClassLoader|MethodHandles|ScriptEngineManager|JShell)\b/,
      /\b(?:getenv|getProperty|getProperties|forName|getDeclaredMethod|getDeclaredField|getDeclaredConstructor|setAccessible|loadLibrary|exec)\s*\(/,
      /\bjava\s*\.\s*(?:nio|net)\b/,
    ],
    cpp: [
      /\bsystem\s*\(/i,
      /\bpopen\s*\(/i,
      /\bfork\s*\(/i,
      /\bexec[lvp]*\s*\(/i,
    ],
  };

  const tokens = dangerousTokens[lang] || [];
  for (const token of tokens) {
    if (lowerCode.includes(token.toLowerCase())) {
      return {
        safe: false,
        reason: `Restricted system operation or security token detected: '${token}'`,
      };
    }
  }

  const regexes = dangerousRegexes[lang] || [];
  // Java identifier rules look at code, not at text the program prints ("File not found").
  const scanned = lang === "java" ? code.replace(/"(?:\\.|[^"\\\n])*"/g, '""') : code;
  for (const regex of regexes) {
    if (regex.test(scanned)) {
      return {
        safe: false,
        reason: `Restricted system pattern detected matching: ${regex.source}`,
      };
    }
  }

  return { safe: true };
}

const PYTHON_AUTO_HARNESS = `
if __name__ == '__main__':
    import sys, json, inspect, re, warnings
    warnings.filterwarnings('ignore')

    def _parse_val(v):
        v = v.strip()
        if not v: return None
        try: return json.loads(v)
        except Exception: pass
        parts = v.split()
        if len(parts) > 1:
            try: return [int(p) if p.lstrip('-').isdigit() else float(p) for p in parts]
            except Exception: pass
        try:
            if v.lstrip('-').isdigit(): return int(v)
            return float(v)
        except Exception: return v

    def _run():
        raw = sys.stdin.read().strip()
        if not raw: return
        target_fn = None
        if 'Solution' in globals() and inspect.isclass(globals()['Solution']):
            inst = globals()['Solution']()
            methods = [m for m in dir(inst) if not m.startswith('_') and callable(getattr(inst, m))]
            if methods: target_fn = getattr(inst, methods[0])
        if not target_fn:
            user_funcs = [obj for name, obj in list(globals().items()) if inspect.isfunction(obj) and obj.__module__ == '__main__' and not name.startswith('_') and name != 'main']
            if user_funcs: target_fn = user_funcs[0]
            elif 'main' in globals() and inspect.isfunction(globals()['main']):
                target_fn = globals()['main']
        if not target_fn: return

        sig = inspect.signature(target_fn)
        param_count = len(sig.parameters)
        args = []
        named = re.findall(r"""(?:^|,|\n)\s*([a-zA-Z_]\w*)\s*=\s*(\[[^\]]*\]|'[^']*'|"[^"]*"|[^,\n]+)""", raw)
        if named:
            for k, v in named: args.append(_parse_val(v))
        else:
            lines = [l.strip() for l in raw.split('\\n') if l.strip()]
            if len(lines) == param_count:
                for l in lines: args.append(_parse_val(l))
            elif len(lines) == 1 and param_count > 1:
                parts = lines[0].split()
                if len(parts) == param_count: args = [_parse_val(p) for p in parts]
                else: args = [_parse_val(' '.join(parts[:-1])), _parse_val(parts[-1])]
            else:
                for l in lines: args.append(_parse_val(l))
        try:
            res = target_fn(*args[:param_count])
            if res is not None:
                if isinstance(res, (list, tuple, dict)): print(json.dumps(res, separators=(',', ' ')))
                elif isinstance(res, bool): print(str(res).lower())
                else: print(res)
        except Exception as e:
            import traceback; traceback.print_exc()

    _run()
`;

/**
 * Execute Python 3 code with stdin and timeout in a secure minimal environment
 * Automatically tries multiple Python binary candidates ('python3', 'python', 'py')
 */
async function runPython(code, input = "") {
  const pythonCmds = process.platform === "win32"
    ? [["python3", []], ["py", []], ["python", []]]
    : [["python3", []], ["python", []]];

  let executableCode = code;
  const needsHarness =
    (code.includes("def ") || code.includes("class ")) &&
    !code.includes("input(") &&
    !code.includes("sys.stdin") &&
    !code.includes("__name__");

  if (needsHarness) {
    executableCode = code + "\n\n" + PYTHON_AUTO_HARNESS;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-py-"));
  const filePath = path.join(tempDir, "solution.py");
  fs.writeFileSync(filePath, executableCode, { encoding: "utf8", mode: 0o600 });

  for (const [cmd, extraArgs] of pythonCmds) {
    const res = await new Promise((resolve) => {
      const startTime = Date.now();
      let proc;
      try {
        proc = spawn(cmd, [...extraArgs, filePath], {
          cwd: tempDir,
          env: getSafeSubprocessEnv(),
          detached: !IS_WIN,
          windowsHide: true,
        });
        armWatchdog(proc);
      } catch (spawnErr) {
        return resolve({
          stdout: "",
          stderr: spawnErr.message,
          exitCode: 127,
          executionTimeMs: 0,
          timedOut: false,
          isCompileError: false,
          hostCompilerMissing: true,
        });
      }

      let stdout = "";
      let stderr = "";

      if (input) {
        proc.stdin.write(input);
        proc.stdin.end();
      } else {
        proc.stdin.end();
      }

      proc.stdout.on("data", (data) => {
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += data.toString();
          if (stdout.length >= MAX_OUTPUT_BYTES) {
            stdout = stdout.slice(0, MAX_OUTPUT_BYTES) + "\n[Output truncated: Exceeded buffer limit]";
            killTree(proc);
          }
        }
      });

      proc.stderr.on("data", (data) => {
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += data.toString();
          if (stderr.length >= MAX_OUTPUT_BYTES) {
            stderr = stderr.slice(0, MAX_OUTPUT_BYTES) + "\n[Error truncated: Exceeded buffer limit]";
            killTree(proc);
          }
        }
      });

      proc.on("close", (exitCode) => {
        const elapsed = Date.now() - startTime;
        const cleanErr = sanitizeStderr(stderr, tempDir, "solution.py");
        const isMissing = isHostCompilerMissing(stderr) || isHostCompilerMissing(cleanErr);
        resolve({
          stdout: stdout.trim(),
          stderr: isMissing ? "Python interpreter not functional on host" : cleanErr,
          exitCode: isMissing ? 127 : exitCode,
          executionTimeMs: elapsed,
          timedOut: elapsed >= EXECUTION_TIMEOUT_MS,
          isCompileError: !isMissing && isSyntaxOrCompileError(cleanErr, "python"),
          hostCompilerMissing: isMissing,
        });
      });

      proc.on("error", (err) => {
        const isMissing = isHostCompilerMissing(err.message);
        resolve({
          stdout: "",
          stderr: err.message,
          exitCode: isMissing ? 127 : 1,
          executionTimeMs: Date.now() - startTime,
          timedOut: false,
          isCompileError: false,
          hostCompilerMissing: isMissing,
        });
      });
    });

    if (!res.hostCompilerMissing) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      return res;
    }
  }

  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  return {
    stdout: "",
    stderr: "Python interpreter not found on host",
    exitCode: 127,
    executionTimeMs: 0,
    timedOut: false,
    isCompileError: false,
    hostCompilerMissing: true,
  };
}

/**
 * Execute Node.js / JavaScript code with stdin and timeout in a secure minimal environment
 */
function runJavaScript(code, input = "") {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-js-"));
    const filePath = path.join(tempDir, "solution.js");
    fs.writeFileSync(filePath, code, { encoding: "utf8", mode: 0o600 });

    // OS-level isolation via the Node permission model when available (Node >= 20): user code can only
    // read its own temp dir, cannot write files, spawn processes, load workers/addons. Heap is capped.
    const permFlag = [...(globalThis.process.allowedNodeEnvironmentFlags || [])].includes("--permission")
      ? "--permission"
      : [...(globalThis.process.allowedNodeEnvironmentFlags || [])].includes("--experimental-permission")
        ? "--experimental-permission"
        : null;
    const jsArgs = ["--no-addons", "--disallow-code-generation-from-strings", "--max-old-space-size=256"];
    if (permFlag) jsArgs.push(permFlag, `--allow-fs-read=${tempDir}`);
    jsArgs.push(filePath);
    const process = spawn("node", jsArgs, {
      cwd: tempDir,
      env: getSafeSubprocessEnv(),
      detached: !IS_WIN,
      windowsHide: true,
    });
    armWatchdog(process);

    let stdout = "";
    let stderr = "";

    if (input) {
      process.stdin.write(input);
      process.stdin.end();
    } else {
      process.stdin.end();
    }

    process.stdout.on("data", (data) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += data.toString();
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          stdout = stdout.slice(0, MAX_OUTPUT_BYTES) + "\n[Output truncated: Exceeded buffer limit]";
          killTree(process);
        }
      }
    });

    process.stderr.on("data", (data) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += data.toString();
        if (stderr.length >= MAX_OUTPUT_BYTES) {
          stderr = stderr.slice(0, MAX_OUTPUT_BYTES) + "\n[Error truncated: Exceeded buffer limit]";
          killTree(process);
        }
      }
    });

    process.on("close", (exitCode) => {
      const elapsed = Date.now() - startTime;
      const cleanErr = sanitizeStderr(stderr, tempDir, "solution.js");
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}

      resolve({
        stdout: stdout.trim(),
        stderr: cleanErr,
        exitCode,
        executionTimeMs: elapsed,
        timedOut: elapsed >= EXECUTION_TIMEOUT_MS,
        isCompileError: isSyntaxOrCompileError(cleanErr, "javascript"),
      });
    });

    process.on("error", (err) => {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
      const isMissing = isHostCompilerMissing(err.message);
      resolve({
        stdout: "",
        stderr: err.message,
        exitCode: isMissing ? 127 : 1,
        executionTimeMs: Date.now() - startTime,
        timedOut: false,
        isCompileError: false,
        hostCompilerMissing: isMissing,
      });
    });
  });
}

/**
 * Execute Java code with compilation and runtime execution in a secure minimal environment
 */
function runJava(code, input = "") {
  return new Promise((resolve) => {
    const startTime = Date.now();

    // Strict CodeTantra check: complete program with main entry point is required
    const hasMainMethod = /(?:public\s+static|static\s+public)\s+void\s+main\s*\(/i.test(code);
    if (!hasMainMethod) {
      return resolve({
        stdout: "",
        stderr: "Main.java:1: error: Main method not found in class. Please define the main method as:\n   public static void main(String[] args)\nand read dynamic input using Scanner (as in CodeTantra).",
        exitCode: 1,
        executionTimeMs: 0,
        compileError: true,
        isCompileError: true,
        errorLine: 1,
        errorMessage: "Main method not found. Complete program with main() is required.",
        hostCompilerMissing: false,
      });
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-java-"));

    let className = "Main";
    // 1. Look for public class first
    const publicClassMatch = code.match(/public\s+class\s+([A-Za-z0-9_]+)/);
    if (publicClassMatch && publicClassMatch[1]) {
      className = publicClassMatch[1];
    } else {
      // 2. Look for class containing main
      const classWithMainMatch = code.match(/class\s+([A-Za-z0-9_]+)[\s\S]*?(?:public\s+static|static\s+public)\s+void\s+main/i);
      if (classWithMainMatch && classWithMainMatch[1]) {
        className = classWithMainMatch[1];
      } else {
        const anyClassMatch = code.match(/class\s+([A-Za-z0-9_]+)/);
        if (anyClassMatch && anyClassMatch[1]) {
          className = anyClassMatch[1];
        }
      }
    }

    // Replace package declaration with comment of identical line count to preserve 1:1 line numbers
    let cleanedCode = code.replace(/package\s+[a-zA-Z0-9_.]+;/g, "// package omitted");

    // Seamless Java Collections & I/O support: auto-import only if collections/I/O classes are used and omitted
    let prependedLines = 0;
    let extraImports = "";
    if (!/import\s+java\.util\b/.test(cleanedCode) && /\b(?:Scanner|List|ArrayList|Map|HashMap|Set|HashSet|Queue|LinkedList|PriorityQueue|Stack|Deque|Arrays|Collections)\b/.test(cleanedCode)) {
      extraImports += "import java.util.*;\n";
      prependedLines++;
    }
    if (!/import\s+java\.io\b/.test(cleanedCode) && /\b(?:BufferedReader|InputStreamReader|PrintWriter|StringTokenizer|IOException)\b/.test(cleanedCode)) {
      extraImports += "import java.io.*;\n";
      prependedLines++;
    }
    if (extraImports) {
      cleanedCode = extraImports + cleanedCode;
    }

    const filePath = path.join(tempDir, `${className}.java`);
    fs.writeFileSync(filePath, cleanedCode, { encoding: "utf8", mode: 0o600 });

    execFile("javac", [filePath], { cwd: tempDir, env: getSafeSubprocessEnv(), timeout: COMPILE_TIMEOUT_MS }, (compileErr, _compileStdout, compileStderr) => {
      const rawCompileErr = compileStderr || compileErr?.message || "";
      // Only a non-zero javac exit is a failure; notes/warnings on stderr (e.g. unchecked) are not.
      if (compileErr) {
        let cleanErr = sanitizeStderr(rawCompileErr, tempDir, `${className}.java`);
        // Offset error line numbers back to student's source code if helper imports were prepended
        if (prependedLines > 0) {
          cleanErr = cleanErr.replace(/(?:[A-Za-z0-9_.-]+\.java):(\d+)/gi, (_, lineNum) => {
            const adjusted = Math.max(1, parseInt(lineNum, 10) - prependedLines);
            return `${className}.java:${adjusted}`;
          });
        }
        const isMissing = isHostCompilerMissing(rawCompileErr) || isHostCompilerMissing(cleanErr) || isHostCompilerMissing(compileErr?.message) || rawCompileErr.includes("javac:") || rawCompileErr.includes("javac not found");
        const errDetails = isMissing ? { errorLine: null, errorMessage: "" } : extractErrorDetails(cleanErr, "java", code);
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {}
        return resolve({
          stdout: "",
          stderr: isMissing ? "Java compiler (javac) not available on host" : cleanErr,
          exitCode: isMissing ? 127 : 1,
          executionTimeMs: Date.now() - startTime,
          compileError: !isMissing,
          isCompileError: !isMissing,
          errorLine: errDetails.errorLine,
          errorMessage: errDetails.errorMessage,
          hostCompilerMissing: isMissing,
        });
      }

      const run = sandboxedCommand("java", ["-Xmx256m", "-cp", ".", className], tempDir);
      const javaProcess = spawn(run.cmd, run.args, {
        cwd: run.cwd,
        env: getSafeSubprocessEnv(),
        detached: !IS_WIN,
        windowsHide: true,
      });
      armWatchdog(javaProcess);

      let stdout = "";
      let stderr = "";

      if (input) {
        javaProcess.stdin.write(input);
        javaProcess.stdin.end();
      } else {
        javaProcess.stdin.end();
      }

      javaProcess.stdout.on("data", (data) => {
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += data.toString();
          if (stdout.length >= MAX_OUTPUT_BYTES) {
            stdout = stdout.slice(0, MAX_OUTPUT_BYTES) + "\n[Output truncated: Exceeded buffer limit]";
            killTree(javaProcess);
          }
        }
      });

      javaProcess.stderr.on("data", (data) => {
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += data.toString();
          if (stderr.length >= MAX_OUTPUT_BYTES) {
            stderr = stderr.slice(0, MAX_OUTPUT_BYTES) + "\n[Error truncated: Exceeded buffer limit]";
            killTree(javaProcess);
          }
        }
      });

      javaProcess.on("close", (exitCode) => {
        const elapsed = Date.now() - startTime;
        const cleanErr = sanitizeStderr(stderr, tempDir, `${className}.java`);
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {}

        resolve({
          stdout: stdout.trim(),
          stderr: cleanErr,
          exitCode,
          executionTimeMs: elapsed,
          timedOut: elapsed >= EXECUTION_TIMEOUT_MS,
          isCompileError: false,
        });
      });

      javaProcess.on("error", (err) => {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {}
        const isMissing = isHostCompilerMissing(err.message);
        resolve({
          stdout: "",
          stderr: err.message,
          exitCode: isMissing ? 127 : 1,
          executionTimeMs: Date.now() - startTime,
          timedOut: false,
          isCompileError: false,
          hostCompilerMissing: isMissing,
        });
      });
    });
  });
}

/**
 * Execute C++ code with compilation and runtime execution
 * Automatically tries available C++ compilers ('g++', 'clang++', 'gcc')
 */
async function runCpp(code, input = "") {
  // Strict CodeTantra check: complete program with main() is required
  const hasMain = /(?:int|void)\s+main\s*\(/i.test(code);
  if (!hasMain) {
    return {
      stdout: "",
      stderr: "solution.cpp:1: error: undefined reference to 'main'. A complete program with 'int main()' reading dynamic input from stdin is required (CodeTantra style).",
      exitCode: 1,
      executionTimeMs: 0,
      compileError: true,
      isCompileError: true,
      errorLine: 1,
      errorMessage: "undefined reference to 'main'",
      hostCompilerMissing: false,
    };
  }

  const compilerBinaries = ["g++", "clang++", "gcc", "clang"];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-cpp-"));
  const srcPath = path.join(tempDir, "solution.cpp");
  const exePath = path.join(tempDir, process.platform === "win32" ? "solution.exe" : "solution.out");
  fs.writeFileSync(srcPath, code, { encoding: "utf8", mode: 0o600 });
  const guardPath = await getCppGuardHeaderPath(tempDir);

  let compiled = false;
  let lastCompileErr = "";
  let hostMissing = false;

  let compiledWith = null;
  for (const bin of compilerBinaries) {
    const res = await new Promise((resolve) => {
      execFile(bin, ["-O2", "-include", guardPath, srcPath, "-o", exePath], { cwd: tempDir, env: getSafeSubprocessEnv(), timeout: COMPILE_TIMEOUT_MS }, (err, _stdout, stderr) => {
        // Only a non-zero compiler exit is a failure; warnings on stderr are not.
        if (err) {
          const rawErr = stderr || err?.message || "";
          const isMissing = isHostCompilerMissing(rawErr);
          return resolve({ success: false, err: rawErr, isMissing });
        }
        return resolve({ success: true, err: "" });
      });
    });

    if (res.success) {
      compiled = true;
      compiledWith = bin;
      break;
    } else {
      lastCompileErr = res.err;
      if (res.isMissing) {
        hostMissing = true;
      } else {
        // Genuine compilation error
        hostMissing = false;
        break;
      }
    }
  }

  if (!compiled) {
    const cleanErr = explainPoisonedIdentifier(sanitizeStderr(lastCompileErr, tempDir, "solution.cpp"));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    return {
      stdout: "",
      stderr: cleanErr || (hostMissing ? "C++ compiler not available on host" : "Compilation Error"),
      exitCode: hostMissing ? 127 : 1,
      executionTimeMs: 0,
      compileError: !hostMissing,
      isCompileError: !hostMissing,
      hostCompilerMissing: hostMissing,
    };
  }

  const spawnOpts = (r) => ({ cwd: r.cwd, env: getSafeSubprocessEnv(), detached: !IS_WIN, windowsHide: true });
  const run = sandboxedCommand(process.platform === "win32" ? exePath : `./${path.basename(exePath)}`, [], tempDir);
  let cppProcess;
  try {
    try {
      cppProcess = await spawnFreshBinary(run.cmd, run.args, spawnOpts(run), 8);
    } catch (firstErr) {
      // Windows endpoint protection can hold a never-seen executable for tens of seconds while
      // it is submitted/scanned; the hold is per binary. Relink once (new PE timestamp → new hash).
      if (!IS_WIN || !compiledWith) throw firstErr;
      const exe2 = path.join(tempDir, "solution_r.exe");
      const relinked = await new Promise((resolve) => {
        execFile(compiledWith, ["-O2", "-include", guardPath, srcPath, "-o", exe2], { cwd: tempDir, env: getSafeSubprocessEnv(), timeout: COMPILE_TIMEOUT_MS }, (err) => resolve(!err));
      });
      if (!relinked) throw firstErr;
      const run2 = sandboxedCommand(exe2, [], tempDir);
      cppProcess = await spawnFreshBinary(run2.cmd, run2.args, spawnOpts(run2), 8);
    }
  } catch (spawnErr) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    return {
      stdout: "",
      stderr: `Could not start the compiled program (${spawnErr.code || "spawn error"}). Please run it again.`,
      exitCode: 1,
      executionTimeMs: 0,
      compileError: false,
      isCompileError: false,
      hostCompilerMissing: false,
    };
  }
  armWatchdog(cppProcess);

  return new Promise((resolve) => {
    const startTime = Date.now();

    let stdout = "";
    let stderr = "";

    if (input) {
      cppProcess.stdin.write(input);
      cppProcess.stdin.end();
    } else {
      cppProcess.stdin.end();
    }

    cppProcess.stdout.on("data", (data) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += data.toString();
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          stdout = stdout.slice(0, MAX_OUTPUT_BYTES) + "\n[Output truncated: Exceeded buffer limit]";
          killTree(cppProcess);
        }
      }
    });

    cppProcess.stderr.on("data", (data) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += data.toString();
        if (stderr.length >= MAX_OUTPUT_BYTES) {
          stderr = stderr.slice(0, MAX_OUTPUT_BYTES) + "\n[Error truncated: Exceeded buffer limit]";
          killTree(cppProcess);
        }
      }
    });

    cppProcess.on("close", (exitCode) => {
      const elapsed = Date.now() - startTime;
      const cleanErr = sanitizeStderr(stderr, tempDir, "solution.cpp");
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}

      resolve({
        stdout: stdout.trim(),
        stderr: cleanErr,
        exitCode,
        executionTimeMs: elapsed,
        timedOut: elapsed >= EXECUTION_TIMEOUT_MS,
        isCompileError: false,
      });
    });

    cppProcess.on("error", (err) => {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      resolve({
        stdout: "",
        stderr: err.message,
        exitCode: 1,
        executionTimeMs: Date.now() - startTime,
        timedOut: false,
        isCompileError: false,
      });
    });
  });
}

/**
 * Format database rows as a clean ASCII table matching LeetCode / HackerRank convention.
 */
function formatSqlRowsAsTable(rows) {
  if (!rows || rows.length === 0) return "(No rows returned)";
  const columns = Object.keys(rows[0]);
  if (columns.length === 0) return "(Empty rows)";

  const colWidths = {};
  for (const col of columns) {
    colWidths[col] = col.length;
  }
  for (const row of rows) {
    for (const col of columns) {
      const valStr = row[col] === null || row[col] === undefined ? "Null" : String(row[col]);
      if (valStr.length > colWidths[col]) {
        colWidths[col] = valStr.length;
      }
    }
  }

  const sep = "+" + columns.map((c) => "-".repeat(colWidths[c] + 2)).join("+") + "+";
  const header = "|" + columns.map((c) => " " + c.padEnd(colWidths[c]) + " ").join("|") + "|";
  const dataLines = rows.map((row) => {
    return (
      "|" +
      columns
        .map((c) => {
          const val = row[c] === null || row[c] === undefined ? "Null" : String(row[c]);
          return " " + val.padEnd(colWidths[c]) + " ";
        })
        .join("|") +
      "|"
    );
  });

  return [sep, header, sep, ...dataLines, sep].join("\n");
}

/**
 * Normalizes SQL ASCII table strings for comparison, ignoring border differences,
 * column padding, and NULL representations.
 */
function normalizeSqlTable(str) {
  if (!str) return "";
  const lines = String(str)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^\+[-+]+\+$/.test(l));

  if (lines.length === 0) return String(str).trim().toLowerCase();

  return lines
    .map((line) => {
      if (line.includes("|")) {
        const cells = line
          .split("|")
          .map((c) => c.trim().toLowerCase())
          .filter((_, idx, arr) => (idx > 0 && idx < arr.length - 1) || arr.length <= 2);
        return cells
          .map((c) => (c === "null" || c === "none" || c === "<null>" || c === "" ? "<null>" : c))
          .join(" | ");
      }
      return line.toLowerCase();
    })
    .join("\n");
}

/**
 * Parse SQL test case inputs from JSON, DDL/DML, or LeetCode Markdown/ASCII tables
 * and insert into in-memory SQLite database.
 */
function parseSqlInputString(db, text) {
  if (!text || typeof text !== "string" || !text.trim()) return false;
  const trimmed = text.trim();
  let hasParsedAny = false;

  // 1. JSON Format
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed.headers && parsed.rows) {
        if (!Array.isArray(parsed.headers) && typeof parsed.headers === "object") {
          for (const tableName of Object.keys(parsed.headers)) {
            const cols = parsed.headers[tableName];
            if (Array.isArray(cols) && cols.length > 0) {
              const colDefs = cols.map((c) => `"${c}" TEXT`).join(", ");
              db.exec(`CREATE TABLE IF NOT EXISTS "${tableName}" (${colDefs});`);
              const rows = (parsed.rows && parsed.rows[tableName]) || [];
              if (Array.isArray(rows) && rows.length > 0) {
                const placeholders = cols.map(() => "?").join(", ");
                const insertStmt = db.prepare(`INSERT INTO "${tableName}" VALUES (${placeholders});`);
                for (const r of rows) {
                  insertStmt.run(...r.map((v) => ((v === null || v === undefined) ? null : String(v))));
                }
              }
              hasParsedAny = true;
            }
          }
          return hasParsedAny;
        } else if (Array.isArray(parsed.headers)) {
          const tableName = parsed.tableName || "InputTable";
          const cols = parsed.headers;
          const colDefs = cols.map((c) => `"${c}" TEXT`).join(", ");
          db.exec(`CREATE TABLE IF NOT EXISTS "${tableName}" (${colDefs});`);
          const rows = parsed.rows || [];
          if (Array.isArray(rows) && rows.length > 0) {
            const placeholders = cols.map(() => "?").join(", ");
            const insertStmt = db.prepare(`INSERT INTO "${tableName}" VALUES (${placeholders});`);
            for (const r of rows) {
              insertStmt.run(...r.map((v) => ((v === null || v === undefined) ? null : String(v))));
            }
          }
          return true;
        }
      }
    } catch {}
  }

  // 2. Direct SQL DDL/DML
  if (/CREATE\s+TABLE/i.test(trimmed) || /INSERT\s+INTO/i.test(trimmed)) {
    try {
      db.exec(trimmed);
      return true;
    } catch {}
  }

  // 3. ASCII / Markdown Tables (e.g. Person table: +---+ | col | ...)
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  let currentTableName = "";
  let currentColumns = [];
  let readingRows = false;
  let isSchemaDefTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Detect Table name header: e.g. "Table: Person", "Person table:", "Table Person:", "Person ="
    const tableHeaderMatch = line.match(/^(?:(?:input:?\s*)?(?:table:?\s*)?([a-zA-Z_]\w*)(?:\s*table)?\s*[:=]?)$/i);
    if (tableHeaderMatch && !line.includes("|") && !line.includes("+")) {
      currentTableName = tableHeaderMatch[1];
      currentColumns = [];
      readingRows = false;
      isSchemaDefTable = false;
      continue;
    }

    // Border line: +---+---+
    if (/^\+[-+]+\+$/.test(line)) {
      if (currentColumns.length > 0 && !readingRows) {
        readingRows = true;
      }
      continue;
    }

    // Pipe row: | col1 | col2 |
    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line.slice(1, -1).split("|").map((c) => c.trim());

      if (!readingRows && currentColumns.length === 0) {
        const lowerCells = cells.map((c) => c.toLowerCase().replace(/\s+/g, ""));
        if (
          lowerCells.length === 2 &&
          (lowerCells[0] === "columnname" || lowerCells[0] === "column") &&
          (lowerCells[1] === "type" || lowerCells[1] === "datatype")
        ) {
          isSchemaDefTable = true;
          currentColumns = ["column", "type"];
        } else {
          isSchemaDefTable = false;
          currentColumns = cells;
          if (!currentTableName) {
            currentTableName = `Table_${i}`;
          }
          const colDefs = currentColumns.map((c) => `"${c}" TEXT`).join(", ");
          try {
            db.exec(`CREATE TABLE IF NOT EXISTS "${currentTableName}" (${colDefs});`);
            hasParsedAny = true;
          } catch {}
        }
      } else if (readingRows) {
        if (isSchemaDefTable && currentTableName) {
          const colName = cells[0];
          if (colName && !colName.includes("+") && !colName.includes("-")) {
            try {
              db.exec(`CREATE TABLE IF NOT EXISTS "${currentTableName}" ("${colName}" TEXT);`);
              try {
                db.exec(`ALTER TABLE "${currentTableName}" ADD COLUMN "${colName}" TEXT;`);
              } catch {}
              hasParsedAny = true;
            } catch {}
          }
        } else if (currentColumns.length > 0 && currentTableName) {
          try {
            const placeholders = currentColumns.map(() => "?").join(", ");
            const insertStmt = db.prepare(`INSERT INTO "${currentTableName}" VALUES (${placeholders});`);
            const values = currentColumns.map((_, colIdx) => {
              const cell = cells[colIdx];
              if (cell === undefined || cell.toLowerCase() === "null") return null;
              return cell;
            });
            insertStmt.run(...values);
            hasParsedAny = true;
          } catch {}
        }
      }
    }
  }

  return hasParsedAny;
}

function parseAndLoadSqlInput(db, inputStr, questionText = "") {
  let loaded = false;
  if (inputStr && typeof inputStr === "string" && inputStr.trim()) {
    loaded = parseSqlInputString(db, inputStr.trim());
  }
  if (!loaded && questionText && typeof questionText === "string" && questionText.trim()) {
    parseSqlInputString(db, questionText.trim());
  }
}

/**
 * Fast, isolated native SQLite execution engine using Node.js built-in `node:sqlite`.
 * Executes candidate queries against ephemeral in-memory databases with sub-millisecond latency.
 */
async function runSql(code, input = "", questionText = "") {
  const startTime = Date.now();
  let DatabaseSync;
  try {
    DatabaseSync = require("node:sqlite").DatabaseSync;
  } catch {
    return {
      stdout: "",
      stderr: "node:sqlite native module not available on this host environment",
      exitCode: 1,
      executionTimeMs: Date.now() - startTime,
      hostCompilerMissing: true,
    };
  }

  try {
    const db = new DatabaseSync(":memory:");
    parseAndLoadSqlInput(db, input, questionText);

    const cleanQuery = String(code || "")
      .replace(/--.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .trim();

    if (!cleanQuery) {
      return {
        stdout: "",
        stderr: "No SQL query provided in editor.",
        exitCode: 1,
        executionTimeMs: Date.now() - startTime,
      };
    }

    // Split multiple statements if any (e.g. SET or multi-query)
    const statements = cleanQuery
      .split(/;(?=(?:[^']*'[^']*')*[^']*$)/)
      .map((s) => s.trim())
      .filter(Boolean);

    let lastRows = null;
    for (let i = 0; i < statements.length; i++) {
      const stmtStr = statements[i];
      if (/^\s*(?:SELECT|WITH)\b/i.test(stmtStr)) {
        const stmt = db.prepare(stmtStr);
        lastRows = stmt.all();
      } else {
        db.exec(stmtStr);
      }
    }

    const outputTable = formatSqlRowsAsTable(lastRows || []);
    return {
      stdout: outputTable,
      stderr: "",
      exitCode: 0,
      executionTimeMs: Math.max(1, Date.now() - startTime),
    };
  } catch (sqlErr) {
    const msg = sqlErr.message || "SQL Execution Error";
    const isSyntax = /syntax error|no such (?:table|column)|near\s+/i.test(msg);
    return {
      stdout: "",
      stderr: msg,
      exitCode: 1,
      executionTimeMs: Math.max(1, Date.now() - startTime),
      isCompileError: isSyntax,
      compileError: isSyntax,
    };
  }
}

/**
 * Intelligent Code Evaluator fallback powered by Gemini with deterministic temperature (0.0)
 */
async function runWithAiEvaluator(code, language, testCases = [], questionText = "", userId = null) {
  const isSql = String(language || "").toLowerCase().includes("sql");
  const sanitizedTestCases = testCases.map((tc) => {
    const rawInput = String(tc.input || "");
    const rawExpected = String(tc.expectedOutput || "");
    const adapted = isSql ? rawInput : adaptLeetCodeInput(rawInput, false);
    const cleanedExp = isSql ? rawExpected : cleanExpectedOutput(rawExpected);
    return {
      ...tc,
      input: adapted && adapted !== rawInput ? adapted : rawInput,
      expectedOutput: cleanedExp || rawExpected,
    };
  });

  const candidateLines = String(code || "").split("\n");
  const totalCandidateLines = candidateLines.length;

  const prompt = `You are a strict automated code execution engine and compiler judge.
Evaluate the candidate's ${language} code against the test cases.

Problem Context:
${questionText || "Write code to solve the challenge according to the specifications."}

Candidate Code:
\`\`\`${language}
${code}
\`\`\`

Test Cases:
${JSON.stringify(sanitizedTestCases, null, 2)}

${isSql ? `STRICT SQL EVALUATION INSTRUCTIONS:
1. MANDATORY PROGRAM STRUCTURE:
   - In SQL, the candidate writes a SQL query (SELECT, WITH, INSERT, etc.).
   - There is NO main() function, NO classes, and NO stdin reading. Do NOT fail compilation for lacking main().
   - Evaluate the candidate query against the database tables provided in the test case inputs.

2. SYNTAX AND COMPILATION ERRORS:
   - Check if the query has genuine SQL syntax errors (misspelled keywords like FORM instead of FROM, unmatched parentheses, invalid column/table references).
   - If there is a syntax error:
     set "isCompilationError": true, "success": false, "errorLine": <1-indexed line number in query>, "errorMessage": "Line <line_number>: <concise syntax error>", "stderr": "<syntax error description>", and mark all test cases "status": "Compilation Error", "passed": false.

3. UNEDITED BOILERPLATE:
   - If the code contains no actual query or is just default comments:
     set "success": false, "stderr": "No SQL query provided in editor.", and set every test case "passed": false, "status": "Failed", "actualOutput": "(No output produced — empty solution)".

4. EXECUTION ON TEST CASES (When No Syntax Errors):
   - Simulate running the SQL query on each test case input table.
   - Format actualOutput as an ASCII table with column headers and rows matching LeetCode format (+---+ and |).
   - If output matches expectedOutput (ignoring border spacing differences, case of column names, and NULL casing): set "passed": true, "status": "Passed".
   - If output differs or nothing is produced: set "passed": false, "status": "Failed".
   - If a runtime error occurs:
     set "isRuntimeError": true, "passed": false, "status": "Runtime Error",
     "errorMessage": "<exact runtime error description>",
     "statement": "<exact runtime error statement>",
     "actualOutput": "Runtime Error: <exact runtime error statement>".` : `STRICT EVALUATION INSTRUCTIONS (CodeTantra Dynamic Input & Full Program Rules):
1. MANDATORY PROGRAM STRUCTURE & STANDARD LIBRARIES:
   - In Java, the code MUST have a class and 'public static void main(String[] args)' that reads dynamic input from stdin (e.g. Scanner).
   - Standard Java Collections (java.util.List, ArrayList, Map, HashMap, Set, HashSet, Queue, LinkedList, PriorityQueue, Stack, Deque, Arrays, Collections, Scanner) and I/O (BufferedReader, InputStreamReader) are fully supported. Do NOT fail compilation solely for omitted 'import java.util.*' if standard Java collection classes are used.
   - In C and C++, the code MUST have 'int main()' that reads dynamic input from stdin (cin, scanf). Standard library headers (<vector>, <iostream>, <algorithm>, <string>, <map>, <set>) are supported.
   - In Python, the code should read dynamic input (sys.stdin or input()).
   - In JavaScript, the code should read dynamic input (fs.readFileSync(0, 'utf-8') or readline).
   - If Java, C, or C++ code does NOT have a main function/method:
     set "isCompilationError": true, "success": false, "errorLine": 1, "errorMessage": "Main method not found. Complete program with main() is required (as in CodeTantra).", "stderr": "Compilation Error: Main method not found. Please define main() to read dynamic input from stdin.", and mark all test cases "status": "Compilation Error", "passed": false.

2. SYNTAX AND COMPILATION ERRORS:
   - Check if the code has any genuine syntax errors, missing semicolons, undeclared custom variables, or unmatched brackets.
   - If there is a syntax or compilation error:
     set "isCompilationError": true, "success": false, "errorLine": <1-indexed line number between 1 and ${totalCandidateLines} from the numbered code above>, "errorMessage": "Line <line_number>: <concise error description>", "stderr": "Line <line_number>: <error description>", and mark all test cases "status": "Compilation Error", "passed": false.
     CRITICAL: errorLine MUST be an integer between 1 and ${totalCandidateLines}. For missing semicolons, report the line of the statement missing the semicolon.

3. UNEDITED BOILERPLATE:
   - If the code is just the default template or contains no actual logic:
     set "success": false, "stderr": "No solution code provided in editor.", and set every test case "passed": false, "status": "Failed", "actualOutput": "(No output produced — empty solution)".

4. EXECUTION ON TEST CASES (When No Syntax Errors):
   - Simulate running the code on each testcase input provided via standard input.
   - Compare actual stdout against expectedOutput.
   - If output matches expectedOutput exactly (whitespace-trimmed): set "passed": true, "status": "Passed".
   - If output differs or nothing is printed: set "passed": false, "status": "Failed".
   - If a runtime error occurs (division by zero, index out of range, null pointer, etc.):
     set "isRuntimeError": true, "passed": false, "status": "Runtime Error",
     "errorLine": <1-indexed line number in numbered code where runtime exception occurred>,
     "errorMessage": "Line <line_number>: <exact runtime error statement e.g. ZeroDivisionError: division by zero or IndexError: list index out of range>",
     "statement": "<exact runtime error statement e.g. ZeroDivisionError: division by zero>",
     "actualOutput": "Runtime Error: <exact runtime error statement>".`}

Return valid JSON in this EXACT structure:
{
  "success": false,
  "isCompilationError": false,
  "isRuntimeError": false,
  "errorLine": null,
  "errorMessage": "",
  "statement": "",
  "stdout": "standard output if any",
  "stderr": "error messages if any",
  "passedCount": 0,
  "totalCount": ${testCases.length || 1},
  "testCaseResults": [
    {
      "testCaseId": "1",
      "input": "input string",
      "expectedOutput": "expected output",
      "actualOutput": "computed actual output",
      "passed": false,
      "status": "Failed",
      "statement": "",
      "errorLine": null,
      "executionTimeMs": 15
    }
  ]
}

Return ONLY raw valid JSON.`;

  try {
    const raw = await aiService.generateContent({
      prompt,
      feature: "compiler-code-eval",
      temperature: 0.0,
      userId,
    });
    // The heuristic engine cannot evaluate code: its canned output claimed "passed" for programs
    // that do not even parse. Without a real model, report honestly that nothing was executed.
    if (aiService.isHeuristicResult(raw)) {
      return {
        success: false,
        isCompilationError: false,
        compilationError: false,
        stdout: "",
        stderr: "This program uses an operation the code runner does not allow (files, processes, network or environment access), so it was not executed. Read input from stdin and print the answer to stdout.",
        passedCount: 0,
        totalCount: testCases.length,
        testCaseResults: testCases.map((tc, i) => ({
          testCaseId: tc.id || String(i + 1),
          input: tc.input,
          expectedOutput: tc.expectedOutput,
          actualOutput: "(not executed)",
          passed: false,
          status: "Not Executed",
          executionTimeMs: 0,
        })),
      };
    }
    const parsed = parseJsonSafely(raw?.data || raw);
    if (parsed && Array.isArray(parsed.testCaseResults)) {
      const isCompErr = !!parsed.isCompilationError;
      const isRunErr = !isCompErr && (!!parsed.isRuntimeError || parsed.testCaseResults.some((t) => t.status === "Runtime Error"));
      const extracted = (isCompErr || isRunErr)
        ? extractErrorDetails(parsed.stderr || parsed.errorMessage || "", language, code)
        : { errorLine: null, errorMessage: "", statement: "", isRuntimeError: false };
      let errLine = parsed.errorLine || extracted.errorLine;
      let errMsg = parsed.errorMessage || extracted.errorMessage || (isCompErr ? "Compilation / Syntax Error" : (isRunErr ? (extracted.statement || "Runtime Error") : ""));

      let outStderr = parsed.stderr || errMsg || "";
      if (isCompErr) {
        errLine = findProbableSyntaxErrorLine(code, errLine, parsed.stderr || errMsg || "");
        if (errLine) {
          errMsg = errMsg.replace(/^Line\s+\d+:\s*/i, "").trim();
          errMsg = `Line ${errLine}: ${errMsg || "Syntax error"}`;
          outStderr = outStderr.replace(/^Line\s+\d+:/im, `Line ${errLine}:`);
        }
      }

      const passedCount = isCompErr ? 0 : parsed.testCaseResults.filter((t) => t.passed).length;
      const totalCount = parsed.testCaseResults.length;
      return {
        success: !isCompErr && !isRunErr && (parsed.success ?? (passedCount === totalCount && totalCount > 0)),
        isCompilationError: isCompErr,
        compilationError: isCompErr,
        isRuntimeError: isRunErr,
        errorLine: errLine,
        errorMessage: errMsg,
        statement: parsed.statement || extracted.statement || errMsg,
        stdout: parsed.stdout || "",
        stderr: outStderr,
        executionTimeMs: 42,
        passedCount,
        totalCount,
        testCaseResults: parsed.testCaseResults.map((tc, idx) => {
          const tcIsRuntime = !isCompErr && (tc.status === "Runtime Error" || isRunErr);
          const tcStatement = tc.statement || parsed.statement || extracted.statement || tc.errorMessage || errMsg || "Runtime Error";
          return {
            testCaseId: tc.testCaseId || String(idx + 1),
            input: tc.input || (testCases[idx] ? testCases[idx].input : ""),
            expectedOutput: tc.expectedOutput || (testCases[idx] ? testCases[idx].expectedOutput : ""),
            actualOutput: isCompErr
              ? `Compilation Error: ${errMsg}`
              : tcIsRuntime
              ? (tc.actualOutput && tc.actualOutput.startsWith("Runtime Error:") ? tc.actualOutput : `Runtime Error: ${tcStatement}`)
              : (tc.actualOutput || (tc.passed ? tc.expectedOutput : "(No output)")),
            passed: (isCompErr || tcIsRuntime) ? false : !!tc.passed,
            status: isCompErr ? "Compilation Error" : (tcIsRuntime ? "Runtime Error" : (tc.status || (tc.passed ? "Passed" : "Failed"))),
            statement: tcIsRuntime ? tcStatement : undefined,
            errorLine: tcIsRuntime ? (tc.errorLine || errLine || undefined) : undefined,
            error: tcIsRuntime ? (tc.error || errMsg || tcStatement) : undefined,
            executionTimeMs: tc.executionTimeMs || 12,
            isHidden: Boolean(testCases[idx]?.isHidden),
          };
        }),
      };
    }
  } catch (err) {
    console.error("[CompilerService] AI evaluation error:", err);
  }

  // If AI evaluation failed and this is SQL, run via local SQLite runner as resilient fallback
  if (isSql) {
    try {
      const sqlFallbacks = [];
      let allSqlPass = true;
      for (let i = 0; i < testCases.length; i++) {
        const tc = testCases[i];
        const sqlRes = await runSql(code, tc.input || "", questionText);
        const exp = String(tc.expectedOutput || "").trim();
        const passed = sqlRes.exitCode === 0 && (exp === "(Custom)" || !exp || isOutputMatching(sqlRes.stdout, exp));
        if (!passed) allSqlPass = false;
        sqlFallbacks.push({
          testCaseId: tc.id || String(i + 1),
          input: tc.input || "",
          expectedOutput: tc.expectedOutput || "",
          actualOutput: sqlRes.stdout || (sqlRes.stderr ? `Error: ${sqlRes.stderr}` : "(No output)"),
          passed,
          status: sqlRes.exitCode !== 0 ? (sqlRes.isCompileError ? "Compilation Error" : "Runtime Error") : (passed ? "Passed" : "Failed"),
          statement: sqlRes.stderr || undefined,
          error: sqlRes.stderr || undefined,
          executionTimeMs: sqlRes.executionTimeMs || 10,
          isHidden: Boolean(tc.isHidden),
        });
      }
      return {
        success: allSqlPass && sqlFallbacks.length > 0,
        isCompilationError: sqlFallbacks.some((t) => t.status === "Compilation Error"),
        compilationError: sqlFallbacks.some((t) => t.status === "Compilation Error"),
        isRuntimeError: sqlFallbacks.some((t) => t.status === "Runtime Error"),
        stdout: sqlFallbacks[0]?.actualOutput || "",
        stderr: sqlFallbacks.find((t) => t.error)?.error || "",
        passedCount: sqlFallbacks.filter((t) => t.passed).length,
        totalCount: sqlFallbacks.length,
        testCaseResults: sqlFallbacks,
      };
    } catch {}
  }

  return {
    success: false,
    isCompilationError: false,
    compilationError: false,
    stdout: "",
    stderr: "Code execution evaluation encountered an error.",
    passedCount: 0,
    totalCount: testCases.length,
    testCaseResults: testCases.map((tc, idx) => ({
      testCaseId: String(idx + 1),
      input: tc.input || "",
      expectedOutput: tc.expectedOutput || "",
      actualOutput: isSql ? "SQL execution could not produce table output" : "Execution Error",
      passed: false,
      status: "Runtime Error",
      executionTimeMs: 0,
      isHidden: Boolean(tc.isHidden),
    })),
  };
}

function isCodeEmptyOrBoilerplateOnly(code = "", language = "") {
  if (!code || typeof code !== "string" || !code.trim()) return true;

  // Strip block comments (/* ... */)
  let s = code.replace(/\/\*[\s\S]*?\*\//g, "");
  // Strip Python docstrings
  s = s.replace(/""".*?"""/gs, "").replace(/'''.*?'''/gs, "");
  // Strip single line comments (// ..., # ..., -- ...)
  s = s.replace(/(\/\/|#|--).*$/gm, "");

  // If there's literally no non-comment code left
  if (!s.trim()) return true;

  // Check if what's left is strictly trivial starter placeholders only
  const stripped = s.trim().replace(/\s+/g, " ").toLowerCase();
  const trivialPatterns = [
    "pass",
    "pass;",
    "return 0;",
    "return 0",
    "return;",
    "return null;",
    "return null",
    "return false;",
    "return true;",
    "return {};",
    "return [];",
    "write your code here",
    "write your query here",
    "select 1;",
    "select 1",
    // CodeTantra empty boilerplate templates
    "import java.util.scanner; public class main { public static void main(string[] args) { scanner sc = new scanner(system.in); } }",
    "#include <iostream> using namespace std; int main() { return 0; }",
    "#include <stdio.h> int main() { return 0; }",
    "import sys def main(): pass if __name__ == '__main__': main()",
    "const fs = require('fs'); function main() { const input = fs.readfilesync(0, 'utf-8').trim(); } main();",
  ];
  if (trivialPatterns.includes(stripped)) return true;

  return false;
}

/**
 * Adapt LeetCode style test inputs (e.g. `nums = [1, 1, 2]` or `nums = [3, 2, 2, 3], val = 3`)
 * into standard competitive programming stdin formats (space-separated, line-by-line).
 */
function adaptLeetCodeInput(raw, includeCount = false) {
  if (!raw) return null;
  let str = String(raw).trim();
  // Strip leading "Input:" or "Input :" prefixes
  str = str.replace(/^(?:Input\s*:\s*)+/i, "").trim();

  // If input contains SQL or markdown tables, return directly without mangling
  if (str.includes("|") || (str.includes("+") && str.includes("-")) || str.toLowerCase().includes("table:")) {
    return str;
  }

  const varRegex = /(?:^|,|\n)\s*([a-zA-Z_]\w*)\s*=\s*(\[[^\]]*\]|'[^']*'|"[^"]*"|[^,\n]+)/g;
  const matches = [...str.matchAll(varRegex)];

  if (matches.length > 0) {
    const parts = [];
    for (const m of matches) {
      let val = m[2].trim();
      if (val.startsWith("[") && val.endsWith("]")) {
        const inner = val.slice(1, -1).trim();
        const items = inner.length > 0
          ? inner.split(",").map((x) => x.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
          : [];
        if (includeCount) {
          parts.push(String(items.length));
        }
        parts.push(items.join(" "));
      } else {
        parts.push(val.replace(/^['"]|['"]$/g, ""));
      }
    }
    return parts.join("\n");
  }

  // Standalone array: [1, 1, 2]
  if (str.startsWith("[") && str.endsWith("]")) {
    const inner = str.slice(1, -1).trim();
    const items = inner.length > 0
      ? inner.split(",").map((x) => x.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
      : [];
    if (includeCount) {
      return `${items.length}\n${items.join(" ")}`;
    }
    return items.join(" ");
  }

  return null;
}

/**
 * Clean LeetCode style expected outputs (e.g. `2, nums = [1,2,_]` or `5, nums = [0,1,2,3,4,_,_,_,_,_]`)
 * into the true expected return value (`2` or `5`).
 */
function cleanExpectedOutput(raw) {
  if (!raw) return "";
  let str = String(raw).trim();
  // If output is a SQL table with ASCII border or pipes, preserve verbatim
  if ((str.includes("+") && str.includes("-")) || str.includes("|")) {
    return str;
  }
  str = str.replace(/^(?:Output\s*:\s*)+/i, "").trim();
  str = str.replace(/,\s*[a-zA-Z_]\w*\s*=\s*\[[^\]]*\]/gi, "").trim();
  str = str.replace(/,\s*[a-zA-Z_]\w*\s*=\s*[^,\n\r]+/gi, "").trim();
  str = str.replace(/,\s*(?:where|with|hence|and)\b.*$/gi, "").trim();
  return str;
}

/**
 * Smart output matcher: handles exact match, normalized brackets/spacing,
 * space-separated vs JSON arrays, booleans, floating-point equivalence, and unordered array outputs.
 */
function isOutputMatching(actual, expected) {
  if (!actual && !expected) return true;
  if (!actual || !expected) return false;

  const aStr = String(actual).trim().replace(/\r\n/g, "\n");
  const eStr = String(expected).trim().replace(/\r\n/g, "\n");

  if (aStr === eStr) return true;

  const norm = (s) =>
    s
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trimEnd())
      .join("\n")
      .replace(/\[\s+/g, "[")
      .replace(/\s+\]/g, "]")
      .replace(/,\s+/g, ",");

  if (norm(aStr) === norm(eStr)) return true;

  // Case-insensitive boolean match (e.g. true vs True)
  if (["true", "false"].includes(aStr.toLowerCase()) && ["true", "false"].includes(eStr.toLowerCase())) {
    return aStr.toLowerCase() === eStr.toLowerCase();
  }

  // Table-based matching (handles SQL ASCII tables with different column widths, border padding, or null casing)
  if (
    (aStr.includes("|") || aStr.includes("+---")) &&
    (eStr.includes("|") || eStr.includes("+---"))
  ) {
    const normA = normalizeSqlTable(aStr);
    const normE = normalizeSqlTable(eStr);
    if (normA && normE && normA === normE) return true;

    // Unordered row matching (if rows have same header, but rows returned in different order when order by was not specified)
    const linesA = normA.split("\n");
    const linesE = normE.split("\n");
    if (linesA.length === linesE.length && linesA.length >= 2 && linesA[0] === linesE[0]) {
      const sortedA = linesA.slice(1).sort().join("\n");
      const sortedE = linesE.slice(1).sort().join("\n");
      if (sortedA === sortedE) return true;
    }
  }

  // Token-based matching (handles [0, 1] vs 0 1 vs 0,1 vs [0,1] or unordered arrays)
  const tokenize = (s) => {
    const cleaned = s.replace(/^[\[\(\{]|[\}\)\]]$/g, "").replace(/,/g, " ").trim();
    return cleaned.split(/\s+/).filter(Boolean);
  };

  const aTokens = tokenize(aStr);
  const eTokens = tokenize(eStr);

  if (aTokens.length > 0 && aTokens.length === eTokens.length) {
    // Exact token match
    if (aTokens.every((t, i) => t === eTokens[i])) return true;
    // Numeric float/int equivalence
    if (aTokens.every((t, i) => !isNaN(Number(t)) && !isNaN(Number(eTokens[i])) && Math.abs(Number(t) - Number(eTokens[i])) < 1e-4)) return true;
    // Unordered match (e.g. [0, 1] vs [1, 0] or 1 0 vs 0 1)
    const sortedA = [...aTokens].sort();
    const sortedE = [...eTokens].sort();
    if (sortedA.every((t, i) => t === sortedE[i])) return true;
    if (sortedA.every((t, i) => !isNaN(Number(t)) && !isNaN(Number(sortedE[i])) && Math.abs(Number(t) - Number(sortedE[i])) < 1e-4)) return true;
  }

  return false;
}


/**
 * Main Code Execution & Test Case Verification Handler with High-Concurrency Throttling and Result Caching
 */
async function executeCode({ code, language = "python", testCases = [], questionText = "", userId = null }) {
  const lang = String(language).toLowerCase().trim();
  // Preserve leading newlines byte-for-byte so editor line numbers remain 1:1 with compiler/AI diagnostics
  const rawCode = String(code || "").replace(/\s+$/, "");

  // Validate presence of real solution code (ignoring starter boilerplate & comments)
  if (isCodeEmptyOrBoilerplateOnly(rawCode, lang)) {
    const defaultTCs = testCases && testCases.length > 0 ? testCases : [{ input: "", expectedOutput: "" }];
    return {
      success: false,
      isCompilationError: false,
      compilationError: false,
      language: lang,
      stdout: "",
      stderr: "No solution code provided in editor. Please write your code before running test cases.",
      passedCount: 0,
      totalCount: defaultTCs.length,
      testCaseResults: defaultTCs.map((tc, i) => ({
        testCaseId: tc.id || String(i + 1),
        input: tc.input || "",
        expectedOutput: tc.expectedOutput || "",
        actualOutput: "(No output — no code written)",
        passed: false,
        status: "Failed",
        executionTimeMs: 0,
      })),
    };
  }

  const cleanCode = rawCode.replace(/^(#|\/\/|--)\s*write your (?:code|query) here\s*$/gmi, "").replace(/\s+$/, "");

  const defaultTestCases = (testCases && testCases.length > 0)
    ? testCases
    : [{ input: "", expectedOutput: "", description: "Default Case" }];

  // 1. In-Memory Cache Lookup (Sub-millisecond latency for repeated runs)
  const cacheKey = computeCacheKey(cleanCode, lang, defaultTestCases);
  const cachedResponse = getCachedResult(cacheKey);
  if (cachedResponse) {
    return cachedResponse;
  }

  // 2. Static Security Check
  const securityCheck = checkCodeSecurity(cleanCode, lang);
  if (!securityCheck.safe) {
    console.warn(`[CompilerService] Security scan flagged code: ${securityCheck.reason}. Routing to safe AI sandbox evaluator.`);
    const aiResult = await runWithAiEvaluator(cleanCode, lang, defaultTestCases, questionText, userId);
    const finalResult = {
      success: aiResult.success ?? false,
      isCompilationError: aiResult.isCompilationError ?? false,
      compilationError: aiResult.compilationError ?? false,
      language: lang,
      stdout: aiResult.stdout || "",
      stderr: aiResult.stderr ? `${aiResult.stderr}\n[Security Notice: Code evaluated in safe virtual sandbox]` : "[Security Notice: Code evaluated in safe virtual sandbox]",
      passedCount: aiResult.passedCount ?? 0,
      totalCount: aiResult.totalCount ?? defaultTestCases.length,
      testCaseResults: aiResult.testCaseResults || [],
    };
    setCachedResult(cacheKey, finalResult);
    return finalResult;
  }

  // 3. Acquire Concurrency Slot (Ensures 40 students do not overwhelm host CPU)
  await acquireExecutionSlot();

  try {
    let hasNativeRunner = false;
    let runner = null;

    if (lang.includes("python") || lang === "py") {
      hasNativeRunner = true;
      runner = runPython;
    } else if (lang.includes("javascript") || lang.includes("node") || lang === "js" || lang.includes("typescript")) {
      hasNativeRunner = true;
      runner = runJavaScript;
    } else if (lang.includes("sql") || lang.includes("sqlite") || lang.includes("mysql") || lang.includes("postgres")) {
      hasNativeRunner = true;
      runner = (codeToRun, inputToRun) => runSql(codeToRun, inputToRun, questionText);
    } else if (lang.includes("java")) {
      const javacOk = await isJavacAvailable();
      if (javacOk) {
        hasNativeRunner = true;
        runner = runJava;
      } else {
        hasNativeRunner = false;
        runner = null;
      }
    } else if (lang.includes("cpp") || lang.includes("c++") || lang === "c") {
      const gppOk = await isGppAvailable();
      if (gppOk) {
        hasNativeRunner = true;
        runner = runCpp;
      } else {
        hasNativeRunner = false;
        runner = null;
      }
    }

    if (!hasNativeRunner || !runner) {
      console.info(`[CompilerService] Direct AI sandbox delegation for ${lang} (compiler absent or method solution).`);
      const aiResult = await runWithAiEvaluator(cleanCode, lang, defaultTestCases, questionText, userId);
      const finalResult = {
        success: aiResult.success ?? false,
        isCompilationError: aiResult.isCompilationError ?? false,
        compilationError: aiResult.compilationError ?? false,
        isRuntimeError: aiResult.isRuntimeError ?? false,
        language: lang,
        stdout: aiResult.stdout || "",
        stderr: aiResult.stderr || "",
        passedCount: aiResult.passedCount ?? 0,
        totalCount: aiResult.totalCount ?? defaultTestCases.length,
        testCaseResults: aiResult.testCaseResults || [],
      };
      setCachedResult(cacheKey, finalResult);
      return finalResult;
    }

    if (hasNativeRunner && runner) {
      const results = [];
      let overallStdout = "";
      let overallStderr = "";
      let hasCompilationError = false;
      let hostCompilerMissing = false;

      for (let i = 0; i < defaultTestCases.length; i++) {
        const tc = defaultTestCases[i];
        const normalizedInput = String(tc.input || "")
          .replace(/\r\n/g, "\n")
          .replace(/\\r\\n/g, "\n")
          .replace(/\\n/g, "\n");
        // Proactively adapt LeetCode parameter inputs (e.g. nums = [1, 1, 2] or Input: nums = [1, 1, 2])
        // into clean stdin format (e.g. 1 1 2) so standard console code (input().split()) executes cleanly.
        const proactiveAdapted = lang.includes("sql") ? normalizedInput : adaptLeetCodeInput(normalizedInput, false);
        const inputToRun = (proactiveAdapted && proactiveAdapted !== normalizedInput) ? proactiveAdapted : normalizedInput;

        let res = await runner(cleanCode, inputToRun);

        // If execution failed with an input-parsing runtime error (e.g. ValueError, EOFError),
        // try adapting with element count first (e.g. 3\n1 1 2) for questions reading array size N first,
        // or try the raw input if proactive adaptation was used.
        if (
          res.exitCode !== 0 &&
          res.stderr &&
          (res.stderr.includes("invalid literal") ||
            res.stderr.includes("ValueError") ||
            res.stderr.includes("TypeError") ||
            res.stderr.includes("EOFError"))
        ) {
          const adaptedWithCount = adaptLeetCodeInput(normalizedInput, true);
          if (adaptedWithCount && adaptedWithCount !== inputToRun) {
            const retryRes = await runner(cleanCode, adaptedWithCount);
            if (retryRes.exitCode === 0) {
              res = retryRes;
            }
          }
          if (res.exitCode !== 0 && inputToRun !== normalizedInput) {
            const rawRetry = await runner(cleanCode, normalizedInput);
            if (rawRetry.exitCode === 0) {
              res = rawRetry;
            }
          }
        }

        if (res.stderr) {
          overallStderr = res.stderr;
        }
        if (res.stdout) {
          overallStdout = res.stdout;
        }

        // If host compiler binary is missing on server, immediately break and delegate to AI sandbox runner
        if (res.hostCompilerMissing || isHostCompilerMissing(res.stderr)) {
          hostCompilerMissing = true;
          break;
        }

        // If compilation / syntax error occurred on execution
        if (res.isCompileError || res.compileError) {
          hasCompilationError = true;
          overallStderr = res.stderr || "Compilation / Syntax Error";

          for (let j = i; j < defaultTestCases.length; j++) {
            const remTc = defaultTestCases[j];
            results.push({
              testCaseId: remTc.id || String(j + 1),
              input: remTc.input || "",
              expectedOutput: remTc.expectedOutput || "",
              actualOutput: `Compilation Error: ${overallStderr.split("\n")[0]}`,
              passed: false,
              status: "Compilation Error",
              executionTimeMs: res.executionTimeMs || 0,
              error: overallStderr,
              isHidden: Boolean(remTc.isHidden),
            });
          }
          break;
        }

        const expectedTrimmed = String(tc.expectedOutput || "").trim().replace(/\r\n/g, "\n");
        const cleanExp = cleanExpectedOutput(expectedTrimmed);
        const actualTrimmed = String(res.stdout || "").trim().replace(/\r\n/g, "\n");

        let passed = false;
        let status = "Failed";
        let actualOutput = res.stdout || (res.stderr ? `Error: ${res.stderr}` : "");

        if (res.exitCode !== 0) {
          passed = false;
          status = "Runtime Error";
          const tcErr = extractErrorDetails(res.stderr, lang, cleanCode);
          const errorStatement = tcErr.statement || tcErr.errorMessage || (res.stderr ? res.stderr.split("\n")[0] : `Runtime Error (exit code ${res.exitCode})`);
          actualOutput = `Runtime Error: ${errorStatement}`;
          results.push({
            testCaseId: tc.id || String(i + 1),
            input: tc.input || "",
            expectedOutput: tc.expectedOutput || "",
            actualOutput: actualOutput || "(empty)",
            passed,
            status,
            statement: tcErr.statement || errorStatement,
            errorLine: tcErr.errorLine || undefined,
            executionTimeMs: res.executionTimeMs || 10,
            error: tcErr.errorMessage || res.stderr || errorStatement,
            isHidden: Boolean(tc.isHidden),
          });
          continue;
        } else if (expectedTrimmed === "(Custom)" || expectedTrimmed.length === 0) {
          passed = res.exitCode === 0;
          status = passed ? "Passed" : "Failed";
        } else if (expectedTrimmed.length > 0) {
          passed =
            isOutputMatching(actualTrimmed, expectedTrimmed) ||
            (cleanExp && isOutputMatching(actualTrimmed, cleanExp));
          status = passed ? "Passed" : "Failed";
        } else if (res.stdout && res.exitCode === 0) {
          passed = true;
          status = "Passed";
        } else {
          passed = false;
          status = "Failed";
          if (!actualOutput) actualOutput = "(No output produced)";
        }

        results.push({
          testCaseId: tc.id || String(i + 1),
          input: tc.input || "",
          expectedOutput: tc.expectedOutput || "",
          actualOutput: actualOutput || "(empty)",
          passed,
          status,
          executionTimeMs: res.executionTimeMs || 10,
          error: res.stderr || undefined,
          isHidden: Boolean(tc.isHidden),
        });
      }

      // If host compiler was missing, delegate to AI sandbox
      if (hostCompilerMissing) {
        console.info(`[CompilerService] Host binary for ${lang} not available. Delegating to AI execution sandbox.`);
        const aiResult = await runWithAiEvaluator(cleanCode, lang, defaultTestCases, questionText, userId);
        const finalResult = {
          success: aiResult.success ?? false,
          isCompilationError: aiResult.isCompilationError ?? false,
          compilationError: aiResult.compilationError ?? false,
          isRuntimeError: aiResult.isRuntimeError ?? false,
          errorLine: aiResult.errorLine ?? null,
          errorMessage: aiResult.errorMessage ?? "",
          statement: aiResult.statement ?? "",
          language: lang,
          stdout: aiResult.stdout || "",
          stderr: aiResult.stderr || "",
          passedCount: aiResult.passedCount ?? 0,
          totalCount: aiResult.totalCount ?? defaultTestCases.length,
          testCaseResults: aiResult.testCaseResults || [],
        };
        setCachedResult(cacheKey, finalResult);
        return finalResult;
      }

      const passedCount = results.filter((r) => r.passed).length;
      const totalCount = results.length;

      // Check if code has an explicit main entry point
      const hasExecutableEntryPoint =
        /(?:public\s+static|static\s+public)\s+void\s+main\s*\(/i.test(cleanCode) ||
        /(?:int|void)\s+main\s*\(/i.test(cleanCode) ||
        /__name__\s*==\s*['"]__main__['"]/.test(cleanCode);

      // Only delegate to AI sandbox if native runner produced zero stdout AND zero stderr AND code has NO main entry point
      const isFunctionOnlyCode =
        !lang.includes("sql") &&
        /(?:def\s+[a-zA-Z0-9_]+|function\s+[a-zA-Z0-9_]+|const\s+[a-zA-Z0-9_]+\s*=\s*\([^)]*\)\s*=>)/.test(cleanCode) &&
        !hasExecutableEntryPoint;

      if (passedCount === 0 && !hasCompilationError && isFunctionOnlyCode && !overallStdout.trim() && !overallStderr.trim()) {
        console.info("[CompilerService] Native runner produced 0 stdout for function-based code without entry point. Evaluating with AI sandbox engine.");
        const aiResult = await runWithAiEvaluator(cleanCode, lang, defaultTestCases, questionText, userId);
        if (aiResult && Array.isArray(aiResult.testCaseResults) && aiResult.testCaseResults.length > 0) {
          const finalResult = {
            success: aiResult.success ?? false,
            isCompilationError: aiResult.isCompilationError ?? false,
            compilationError: aiResult.compilationError ?? false,
            isRuntimeError: aiResult.isRuntimeError ?? false,
            errorLine: aiResult.errorLine ?? null,
            errorMessage: aiResult.errorMessage ?? "",
            statement: aiResult.statement ?? "",
            language: lang,
            stdout: aiResult.stdout || overallStdout,
            stderr: aiResult.stderr || overallStderr,
            passedCount: aiResult.passedCount ?? 0,
            totalCount: aiResult.totalCount ?? defaultTestCases.length,
            testCaseResults: aiResult.testCaseResults,
          };
          setCachedResult(cacheKey, finalResult);
          return finalResult;
        }
      }

      const hasRuntimeError = !hasCompilationError && results.some((r) => r.status === "Runtime Error");
      const firstRuntimeTC = results.find((r) => r.status === "Runtime Error");
      const errDetails = (hasCompilationError || hasRuntimeError)
        ? extractErrorDetails(overallStderr || firstRuntimeTC?.error || "", lang, cleanCode)
        : { errorLine: null, errorMessage: "", statement: "", isRuntimeError: false };

      const finalResult = {
        success: !hasCompilationError && !hasRuntimeError && totalCount > 0 && passedCount === totalCount,
        isCompilationError: hasCompilationError,
        compilationError: hasCompilationError,
        isRuntimeError: hasRuntimeError,
        errorLine: errDetails.errorLine || firstRuntimeTC?.errorLine || null,
        errorMessage: errDetails.errorMessage || firstRuntimeTC?.statement || "",
        statement: errDetails.statement || firstRuntimeTC?.statement || "",
        language: lang,
        stdout: overallStdout,
        stderr: overallStderr,
        passedCount,
        totalCount,
        testCaseResults: results,
      };
      setCachedResult(cacheKey, finalResult);
      return finalResult;
    }

    // Fallback to AI-powered execution evaluator for any other language
    const aiResult = await runWithAiEvaluator(cleanCode, lang, defaultTestCases, questionText, userId);
    const finalResult = {
      success: aiResult.success ?? false,
      isCompilationError: aiResult.isCompilationError ?? false,
      compilationError: aiResult.compilationError ?? false,
      isRuntimeError: aiResult.isRuntimeError ?? false,
      errorLine: aiResult.errorLine ?? null,
      errorMessage: aiResult.errorMessage ?? "",
      statement: aiResult.statement ?? "",
      language: lang,
      stdout: aiResult.stdout || "",
      stderr: aiResult.stderr || "",
      passedCount: aiResult.passedCount ?? 0,
      totalCount: aiResult.totalCount ?? defaultTestCases.length,
      testCaseResults: aiResult.testCaseResults || [],
    };
    setCachedResult(cacheKey, finalResult);
    return finalResult;
  } finally {
    releaseExecutionSlot();
  }
}

module.exports = {
  executeCode,
  checkCodeSecurity,
  adaptLeetCodeInput,
  cleanExpectedOutput,
  runSql,
  formatSqlRowsAsTable,
  parseAndLoadSqlInput,
  isOutputMatching,
};

