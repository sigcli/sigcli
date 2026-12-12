import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

import type { ILogger } from '../../types/index.js';
import { killProcessTree } from '../../utils/process-kill.js';
import {
    fetchJson,
    findFreePort,
    isCdpResponding,
    waitForBrowserReady,
} from './browser-lifecycle.js';
import { connectCdpWs } from './cdp-ws.js';

export interface CdpState {
    pid: number;
    port: number;
    users: number[];
    createdAt: number;
}

export interface AcquireResult {
    port: number;
    wsUrl: string;
}

const STATE_FILENAME = '.cdp-state.json';
const LOCK_FILENAME = '.cdp-state.lock';

function statePath(dataDir: string): string {
    return join(dataDir, STATE_FILENAME);
}

function lockPath(dataDir: string): string {
    return join(dataDir, LOCK_FILENAME);
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function ensureDir(dataDir: string): Promise<void> {
    await mkdir(dataDir, { recursive: true });
}

async function readCdpState(dataDir: string): Promise<CdpState | null> {
    try {
        const raw = await readFile(statePath(dataDir), 'utf8');
        const state = JSON.parse(raw) as CdpState;
        if (!state.pid || !state.port) return null;
        return state;
    } catch {
        return null;
    }
}

async function writeCdpState(dataDir: string, state: CdpState): Promise<void> {
    const temporaryDir = await mkdtemp(join(dataDir, '.cdp-state-'));
    const temporaryFile = join(temporaryDir, STATE_FILENAME);
    try {
        await writeFile(temporaryFile, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
        await rename(temporaryFile, statePath(dataDir));
    } finally {
        await rm(temporaryDir, { recursive: true, force: true });
    }
}

async function clearCdpState(dataDir: string): Promise<void> {
    await unlink(statePath(dataDir)).catch(() => {});
}

async function withStateLock<T>(
    dataDir: string,
    staleMs: number,
    fn: () => Promise<T>,
): Promise<T> {
    await ensureDir(dataDir);
    const lp = lockPath(dataDir);
    await writeFile(lp, '', { flag: 'a', mode: 0o600 });

    let release: (() => Promise<void>) | undefined;
    try {
        release = await lockfile.lock(lp, {
            retries: { retries: 10, minTimeout: 200, maxTimeout: 2000 },
            stale: staleMs,
        });
        return await fn();
    } finally {
        if (release) {
            await release().catch(() => {});
        }
    }
}

export async function acquireBrowser(
    dataDir: string,
    execPath: string,
    browserArgs: string[],
    timeoutMs: number,
    logger: ILogger,
    entryUrl: string,
): Promise<AcquireResult> {
    const { port, alreadyReady } = await withStateLock(dataDir, 30000, async () => {
        const state = await readCdpState(dataDir);

        if (state) {
            logger.info(
                `found CDP state: pid=${state.pid}, port=${state.port}, users=${JSON.stringify(state.users)}`,
            );
            if (isProcessAlive(state.pid)) {
                logger.info(`browser pid=${state.pid} is alive, checking CDP port ${state.port}`);
                if (await isCdpResponding(state.port)) {
                    logger.info(`reusing existing browser (pid=${state.pid}, port=${state.port})`);
                    state.users = pruneDeadUsers(state.users);
                    state.users.push(process.pid);
                    await writeCdpState(dataDir, state);
                    return { port: state.port, alreadyReady: true };
                }
                logger.info(
                    `browser alive but CDP not responding on port ${state.port}, killing pid=${state.pid}`,
                );
                killProcessTree(state.pid);
            } else {
                logger.info(`stale CDP state: pid=${state.pid} is dead, cleaning up`);
            }
            await clearCdpState(dataDir);
        }

        const port = await findFreePort();
        const args = [...browserArgs.filter((a) => !a.startsWith('--remote-debugging-port='))];
        args.unshift(`--remote-debugging-port=${port}`);

        logger.info(`spawning browser: ${execPath} (CDP port ${port})`);
        const browser = spawn(execPath, args, {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
        });

        if (!browser.pid) {
            throw new Error('Failed to spawn browser process');
        }
        browser.unref();
        logger.info(`browser spawned with pid=${browser.pid}`);

        // Detect singleton rejection: if process exits within 2s, another
        // instance owns this data-dir. Find and kill the orphan, then retry.
        const earlyExit = await waitForEarlyExit(browser, 2000);
        if (earlyExit) {
            logger.info(`browser exited immediately (singleton rejection), looking for orphan`);
            const orphanPort = await findOrphanCdpPort(dataDir, logger);
            if (orphanPort && (await isCdpResponding(orphanPort))) {
                logger.info(`found orphan browser on port ${orphanPort}, reusing`);
                const orphanPid = await getPidForPort(orphanPort);
                const newState: CdpState = {
                    pid: orphanPid ?? 0,
                    port: orphanPort,
                    users: [process.pid],
                    createdAt: Date.now(),
                };
                await writeCdpState(dataDir, newState);
                return { port: orphanPort, alreadyReady: true };
            }
            // Can't find orphan's CDP port — kill anything using this data-dir
            await killOrphanByDataDir(dataDir, logger);
            // Retry spawn
            const retryPort = await findFreePort();
            const retryArgs = [
                ...browserArgs.filter((a) => !a.startsWith('--remote-debugging-port=')),
            ];
            retryArgs.unshift(`--remote-debugging-port=${retryPort}`);
            logger.info(`retrying browser spawn on port ${retryPort}`);
            const retryBrowser = spawn(execPath, retryArgs, {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            });
            if (!retryBrowser.pid) {
                throw new Error('Failed to spawn browser process on retry');
            }
            retryBrowser.unref();
            const retryState: CdpState = {
                pid: retryBrowser.pid,
                port: retryPort,
                users: [process.pid],
                createdAt: Date.now(),
            };
            await writeCdpState(dataDir, retryState);
            return { port: retryPort, alreadyReady: false };
        }

        const newState: CdpState = {
            pid: browser.pid,
            port,
            users: [process.pid],
            createdAt: Date.now(),
        };
        await writeCdpState(dataDir, newState);

        return { port, alreadyReady: false };
    });

    logger.info(`waiting for CDP ready on port ${port}`);
    const wsUrl = await waitForBrowserReady(port, timeoutMs);
    logger.info(`browser CDP ready: wsUrl=${wsUrl}`);

    if (alreadyReady) {
        await openNewTab(wsUrl, entryUrl, logger);
    }

    return { port, wsUrl };
}

async function openNewTab(wsUrl: string, url: string, logger: ILogger): Promise<void> {
    let cdp:
        | {
              send: (
                  method: string,
                  params?: Record<string, unknown>,
                  sessionId?: string,
              ) => Promise<unknown>;
              close: () => void;
          }
        | undefined;
    try {
        cdp = await connectCdpWs(wsUrl);
        await cdp.send('Target.createTarget', { url });
        logger.info(`opened new tab for ${url}`);
    } catch (e) {
        logger.warn(`failed to open new tab for ${url}: ${(e as Error).message}`);
    } finally {
        cdp?.close();
    }
}

export async function releaseBrowser(dataDir: string, logger: ILogger): Promise<void> {
    try {
        await withStateLock(dataDir, 10000, async () => {
            const state = await readCdpState(dataDir);
            if (!state) {
                logger.info(`release: no CDP state file, nothing to do`);
                return;
            }

            logger.info(
                `release: removing self (pid=${process.pid}) from users=${JSON.stringify(state.users)}`,
            );
            state.users = state.users.filter((pid) => pid !== process.pid);
            state.users = pruneDeadUsers(state.users);

            if (state.users.length > 0) {
                logger.info(
                    `release: ${state.users.length} other user(s) still active, keeping browser`,
                );
                await writeCdpState(dataDir, state);
                return;
            }

            logger.info(`release: no remaining users, closing browser pid=${state.pid}`);
            if (isProcessAlive(state.pid)) {
                await closeBrowserGracefully(state.port, state.pid, logger);
            }
            await clearCdpState(dataDir);
        });
    } catch (e) {
        logger.warn(`release: failed to acquire lock: ${(e as Error).message}`);
    }
}

/**
 * Gracefully close the browser via CDP Browser.close, which flushes cookies to disk.
 * Falls back to SIGKILL if the browser doesn't exit within timeout.
 */
async function closeBrowserGracefully(
    port: number,
    pid: number,
    logger: ILogger,
    timeoutMs = 5000,
): Promise<void> {
    try {
        const json = await fetchJson(`http://127.0.0.1:${port}/json/version`);
        const wsUrl = json.webSocketDebuggerUrl as string;
        if (wsUrl) {
            const cdp = await connectCdpWs(wsUrl);
            await cdp.send('Browser.close').catch(() => {});
            cdp.close();
            logger.info(`release: sent Browser.close, waiting for exit`);

            // Wait for process to exit
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline && isProcessAlive(pid)) {
                await new Promise((r) => setTimeout(r, 200));
            }

            if (!isProcessAlive(pid)) {
                logger.info(`release: browser exited gracefully`);
                return;
            }
        }
    } catch {
        // CDP connection failed — fall through to force kill
    }

    logger.info(`release: graceful close failed, force killing pid=${pid}`);
    killProcessTree(pid);
}

function pruneDeadUsers(users: number[]): number[] {
    return users.filter((pid) => isProcessAlive(pid));
}

function waitForEarlyExit(child: ChildProcess, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
        let exited = false;
        child.on('exit', () => {
            exited = true;
            resolve(true);
        });
        setTimeout(() => {
            if (!exited) resolve(false);
        }, ms);
    });
}

async function findOrphanCdpPort(dataDir: string, logger: ILogger): Promise<number | null> {
    const socketPath = join(dataDir, 'SingletonSocket');
    if (!existsSync(socketPath)) {
        logger.info(`no SingletonSocket found, orphan may have exited`);
        return null;
    }

    // Find the orphan's process and parse its command line.
    if (process.platform === 'win32') {
        return findOrphanPortWindows(dataDir, logger);
    }
    return findOrphanPortUnix(dataDir, logger);
}

interface ListedProcess {
    pid: number;
    commandLine: string;
}

function usesDataDir(commandLine: string, dataDir: string): boolean {
    const flag = '--user-data-dir=';
    const args = [`${flag}${dataDir}`, `${flag}"${dataDir}"`, `${flag}'${dataDir}'`];
    return args.some((arg) => {
        let index = commandLine.indexOf(arg);
        while (index !== -1) {
            const before = commandLine[index - 1];
            const end = index + arg.length;
            const after = commandLine[end];
            if (
                ((index === 0 || /\s/.test(before)) &&
                    (end === commandLine.length || /\s/.test(after))) ||
                ((before === '"' || before === "'") &&
                    after === before &&
                    (end + 1 === commandLine.length || /\s/.test(commandLine[end + 1])))
            ) {
                return true;
            }
            index = commandLine.indexOf(arg, index + 1);
        }
        return false;
    });
}

function listUnixProcesses(): ListedProcess[] {
    const output = execFileSync('ps', ['-axww', '-o', 'pid=,args='], {
        encoding: 'utf-8',
        timeout: 5000,
    });
    const processes: ListedProcess[] = [];
    for (const line of output.split('\n')) {
        const match = line.match(/^\s*(\d+)\s+(.*)$/);
        if (match) processes.push({ pid: Number(match[1]), commandLine: match[2] });
    }
    return processes;
}

function listWindowsProcesses(): ListedProcess[] {
    try {
        // Query all processes: paths must not become WQL or PowerShell source.
        const output = execFileSync(
            'wmic',
            ['process', 'get', 'CommandLine,ProcessId', '/format:list'],
            {
                encoding: 'utf-8',
                timeout: 5000,
            },
        );
        const processes: ListedProcess[] = [];
        for (const record of output.replace(/\r/g, '').split(/\n\s*\n/)) {
            const commandLine = record.match(/^CommandLine=(.*)$/m);
            const pid = record.match(/^ProcessId=(\d+)\s*$/m);
            if (commandLine && pid) {
                processes.push({ pid: Number(pid[1]), commandLine: commandLine[1] });
            }
        }
        return processes;
    } catch {
        // WMIC is absent on newer Windows versions.
        const output = execFileSync(
            'powershell',
            [
                '-NoProfile',
                '-Command',
                'Get-CimInstance Win32_Process | Select-Object CommandLine,ProcessId | ConvertTo-Json -Compress',
            ],
            { encoding: 'utf-8', timeout: 10000 },
        );
        const records = JSON.parse(output) as
            | { CommandLine: string | null; ProcessId: number }
            | { CommandLine: string | null; ProcessId: number }[]
            | null;
        const processes: ListedProcess[] = [];
        for (const record of Array.isArray(records) ? records : records ? [records] : []) {
            if (record.CommandLine !== null) {
                processes.push({ pid: record.ProcessId, commandLine: record.CommandLine });
            }
        }
        return processes;
    }
}

async function findOrphanPortUnix(dataDir: string, logger: ILogger): Promise<number | null> {
    try {
        const orphan = listUnixProcesses().find(
            ({ commandLine }) =>
                usesDataDir(commandLine, dataDir) &&
                /--remote-debugging-port=\d+/.test(commandLine),
        );
        const match = orphan?.commandLine.match(/--remote-debugging-port=(\d+)/);
        if (match) {
            const port = parseInt(match[1], 10);
            logger.info(`found orphan CDP port ${port} from process list`);
            return port;
        }
    } catch {
        // No matching process
    }
    return null;
}

async function findOrphanPortWindows(dataDir: string, logger: ILogger): Promise<number | null> {
    try {
        const orphan = listWindowsProcesses().find(
            ({ commandLine }) =>
                usesDataDir(commandLine, dataDir) &&
                /--remote-debugging-port=\d+/.test(commandLine),
        );
        const match = orphan?.commandLine.match(/--remote-debugging-port=(\d+)/);
        if (match) {
            const port = parseInt(match[1], 10);
            logger.info(`found orphan CDP port ${port} from Windows process list`);
            return port;
        }
    } catch {
        // No matching process on either method
    }
    return null;
}

async function getPidForPort(port: number): Promise<number | null> {
    if (process.platform === 'win32') {
        try {
            const output = execFileSync('netstat', ['-ano'], {
                encoding: 'utf-8',
                timeout: 5000,
            });
            for (const line of output.split('\n')) {
                const fields = line.trim().split(/\s+/);
                if (fields[1]?.endsWith(`:${port}`) && fields[3] === 'LISTENING') {
                    return parseInt(fields[4], 10);
                }
            }
        } catch {
            // ignore
        }
        return null;
    }
    try {
        const output = execFileSync('lsof', ['-ti', `:${port}`], {
            encoding: 'utf-8',
            timeout: 5000,
        });
        const pid = parseInt(output.trim().split('\n')[0], 10);
        return isNaN(pid) ? null : pid;
    } catch {
        return null;
    }
}

async function killOrphanByDataDir(dataDir: string, logger: ILogger): Promise<void> {
    try {
        const processes =
            process.platform === 'win32' ? listWindowsProcesses() : listUnixProcesses();
        for (const { pid, commandLine } of processes) {
            if (!usesDataDir(commandLine, dataDir)) continue;
            try {
                if (process.platform === 'win32') {
                    execFileSync('taskkill', ['/F', '/PID', String(pid)], {
                        stdio: 'ignore',
                        timeout: 5000,
                    });
                } else {
                    process.kill(pid, 'SIGTERM');
                }
                logger.info(`killed orphan browser pid=${pid}`);
            } catch {
                logger.warn(`failed to kill orphan browser pid=${pid} (may already be gone)`);
            }
        }
    } catch {
        logger.warn(`failed to find orphan browser processes`);
    }
    // Give OS time to release resources
    await new Promise((r) => setTimeout(r, 1000));
}
