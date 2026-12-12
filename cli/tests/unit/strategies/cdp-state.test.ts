import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    findFreePort,
    isCdpResponding,
    waitForBrowserReady,
} from '../../../src/strategies/browser/browser-lifecycle.js';
import { acquireBrowser } from '../../../src/strategies/browser/cdp-state.js';
import { connectCdpWs } from '../../../src/strategies/browser/cdp-ws.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn(), spawn: vi.fn() }));
vi.mock('node:fs', () => ({ existsSync: vi.fn() }));
vi.mock('node:fs/promises', () => ({
    mkdir: vi.fn().mockResolvedValue(undefined),
    mkdtemp: vi.fn(),
    rm: vi.fn(),
    readFile: vi.fn(),
    rename: vi.fn(),
    unlink: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn(),
}));
vi.mock('proper-lockfile', () => ({
    default: { lock: vi.fn().mockResolvedValue(vi.fn().mockResolvedValue(undefined)) },
}));
vi.mock('../../../src/strategies/browser/browser-lifecycle.js', () => ({
    findFreePort: vi.fn().mockResolvedValue(9000),
    isCdpResponding: vi.fn().mockResolvedValue(true),
    waitForBrowserReady: vi
        .fn()
        .mockImplementation(async (port: number) => `ws://localhost:${port}`),
}));
vi.mock('../../../src/strategies/browser/cdp-ws.js', () => ({
    connectCdpWs: vi.fn().mockResolvedValue({ send: vi.fn(), close: vi.fn() }),
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const exec = vi.mocked(execFileSync);
const files = new Map<string, string>();
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    files.clear();
    vi.mocked(mkdir).mockResolvedValue(undefined);
    vi.mocked(mkdtemp).mockImplementation(async (prefix) => `${prefix}test`);
    vi.mocked(rm).mockResolvedValue(undefined);
    vi.mocked(unlink).mockResolvedValue(undefined);
    vi.mocked(lockfile.lock).mockResolvedValue(vi.fn().mockResolvedValue(undefined));
    vi.mocked(findFreePort).mockResolvedValue(9000);
    vi.mocked(isCdpResponding).mockResolvedValue(true);
    vi.mocked(waitForBrowserReady).mockImplementation(async (port) => `ws://localhost:${port}`);
    vi.mocked(connectCdpWs).mockResolvedValue({ send: vi.fn(), close: vi.fn() });
    vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFile).mockImplementation(async (path) => {
        const content = files.get(path as string);
        if (content === undefined) throw new Error('ENOENT');
        return content;
    });
    vi.mocked(writeFile).mockImplementation(async (path, content) => {
        files.set(path as string, content as string);
    });
    vi.mocked(rename).mockImplementation(async (from, to) => {
        files.set(String(to), files.get(String(from))!);
        files.delete(String(from));
    });
    vi.mocked(spawn).mockImplementation(
        () =>
            ({
                pid: 500,
                unref: vi.fn(),
                on: vi.fn((event, listener) => {
                    if (event === 'exit') queueMicrotask(() => listener(0));
                }),
            }) as unknown as ChildProcess,
    );
});

afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
});

function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

async function acquire(dataDir: string) {
    const pending = acquireBrowser(
        dataDir,
        '/browser',
        [`--user-data-dir=${dataDir}`],
        10000,
        logger,
        'https://example.com',
    );
    await vi.advanceTimersByTimeAsync(1000);
    return pending;
}

function state(dataDir: string) {
    return JSON.parse(files.get(join(dataDir, '.cdp-state.json'))!);
}

function wmicRecord(pid: number, commandLine: string): string {
    return `CommandLine=${commandLine}\r\r\nProcessId=${pid}\r\r\n\r\r\n`;
}

describe('CDP orphan discovery with literal paths', () => {
    it('reuses only the Unix process whose literal profile path and CDP flag both match', async () => {
        setPlatform('darwin');
        const dataDir = '/tmp/profile \'";$(touch unexpected)|&`id`[a].*';
        exec.mockImplementation((file) => {
            if (file === 'ps')
                return [
                    ` 101 chrome --user-data-dir=${dataDir}-other --remote-debugging-port=7777`,
                    ' 102 chrome --user-data-dir=/tmp/another --remote-debugging-port=8888',
                    ` 103 chrome --user-data-dir=${dataDir} --no-first-run`,
                    ` 104 chrome --user-data-dir=${dataDir} --remote-debugging-port=9222`,
                ].join('\n');
            if (file === 'lsof') return '104\n105\n';
            throw new Error(`unexpected executable ${file}`);
        });

        expect(await acquire(dataDir)).toEqual({ port: 9222, wsUrl: 'ws://localhost:9222' });
        expect(state(dataDir)).toMatchObject({ pid: 104, port: 9222, users: [process.pid] });
        expect(exec.mock.calls.map(([file, args]) => [file, args])).toEqual([
            ['ps', ['-axww', '-o', 'pid=,args=']],
            ['lsof', ['-ti', ':9222']],
        ]);
        expect(spawn).toHaveBeenCalledWith(
            '/browser',
            ['--remote-debugging-port=9000', `--user-data-dir=${dataDir}`],
            { detached: true, stdio: 'ignore', windowsHide: true },
        );
    });

    it('parses WMIC records and matches only the local listening port, including IPv6', async () => {
        setPlatform('win32');
        const dataDir = "C:\\profiles\\O'Brien;$(Write-Output bad)&[a].*";
        exec.mockImplementation((file) => {
            if (file === 'wmic')
                return (
                    wmicRecord(
                        101,
                        `chrome --user-data-dir="${dataDir}-other" --remote-debugging-port=7777`,
                    ) +
                    wmicRecord(
                        102,
                        `chrome --user-data-dir="${dataDir}" --remote-debugging-port=9222`,
                    )
                );
            if (file === 'netstat')
                return [
                    ' TCP  127.0.0.1:92220  0.0.0.0:0  LISTENING  101',
                    ' TCP  127.0.0.1:1234  127.0.0.1:9222  ESTABLISHED  999',
                    ' TCP  [::1]:9222  [::]:0  LISTENING  102',
                ].join('\r\n');
            throw new Error(`unexpected executable ${file}`);
        });

        expect(await acquire(dataDir)).toEqual({ port: 9222, wsUrl: 'ws://localhost:9222' });
        expect(state(dataDir)).toMatchObject({ pid: 102, port: 9222 });
        expect(exec.mock.calls.map(([file, args]) => [file, args])).toEqual([
            ['wmic', ['process', 'get', 'CommandLine,ProcessId', '/format:list']],
            ['netstat', ['-ano']],
        ]);
    });

    it.each(['single', 'array'] as const)(
        'uses static PowerShell when WMIC is unavailable (%s result)',
        async (shape) => {
            setPlatform('win32');
            const dataDir = "C:\\profiles\\';Stop-Process -Id 123;# [x]";
            const record = {
                CommandLine: `chrome "--user-data-dir=${dataDir}" --remote-debugging-port=9333`,
                ProcessId: 123,
            };
            exec.mockImplementation((file) => {
                if (file === 'wmic') throw new Error('wmic unavailable');
                if (file === 'powershell')
                    return JSON.stringify(
                        shape === 'single'
                            ? record
                            : [
                                  { CommandLine: null, ProcessId: 4 },
                                  {
                                      CommandLine:
                                          'chrome --user-data-dir=C:\\other --remote-debugging-port=9111',
                                      ProcessId: 5,
                                  },
                                  record,
                              ],
                    );
                if (file === 'netstat') return ' TCP  127.0.0.1:9333  0.0.0.0:0  LISTENING  123';
                throw new Error(`unexpected executable ${file}`);
            });

            expect(await acquire(dataDir)).toEqual({ port: 9333, wsUrl: 'ws://localhost:9333' });
            expect(state(dataDir)).toMatchObject({ pid: 123, port: 9333 });
            expect(exec).toHaveBeenCalledWith(
                'powershell',
                [
                    '-NoProfile',
                    '-Command',
                    'Get-CimInstance Win32_Process | Select-Object CommandLine,ProcessId | ConvertTo-Json -Compress',
                ],
                { encoding: 'utf-8', timeout: 10000 },
            );
        },
    );

    it('terminates only matching Unix orphan PIDs before retrying, not regex or prefix matches', async () => {
        setPlatform('linux');
        vi.mocked(existsSync).mockReturnValue(false);
        const dataDir = '/tmp/profile[a].*\'";$()';
        exec.mockReturnValue(
            [
                `101 chrome --user-data-dir=${dataDir}-other`,
                '102 chrome --user-data-dir=/tmp/profileaZZ',
                `103 chrome --user-data-dir=${dataDir}`,
                `104 chrome --user-data-dir="${dataDir}" --no-first-run`,
            ].join('\n'),
        );

        expect(await acquire(dataDir)).toEqual({ port: 9000, wsUrl: 'ws://localhost:9000' });
        expect(process.kill).toHaveBeenCalledTimes(2);
        expect(process.kill).toHaveBeenNthCalledWith(1, 103, 'SIGTERM');
        expect(process.kill).toHaveBeenNthCalledWith(2, 104, 'SIGTERM');
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(state(dataDir)).toMatchObject({ pid: 500, port: 9000 });
    });

    it('terminates Windows orphans by literal PID and keeps trying if one has exited', async () => {
        setPlatform('win32');
        vi.mocked(existsSync).mockReturnValue(false);
        const dataDir = "C:\\profiles\\';Write-Output bad;# [x]";
        exec.mockImplementation((file, args) => {
            if (file === 'wmic')
                return (
                    wmicRecord(101, `chrome --user-data-dir="${dataDir}-other"`) +
                    wmicRecord(102, `chrome --user-data-dir="${dataDir}"`) +
                    wmicRecord(103, `chrome --user-data-dir="${dataDir}"`)
                );
            if (file === 'taskkill') {
                if (args?.[2] === '102') throw new Error('already gone');
                return '';
            }
            throw new Error(`unexpected executable ${file}`);
        });

        expect(await acquire(dataDir)).toEqual({ port: 9000, wsUrl: 'ws://localhost:9000' });
        expect(exec.mock.calls.filter(([file]) => file === 'taskkill')).toEqual([
            ['taskkill', ['/F', '/PID', '102'], { stdio: 'ignore', timeout: 5000 }],
            ['taskkill', ['/F', '/PID', '103'], { stdio: 'ignore', timeout: 5000 }],
        ]);
        expect(logger.warn).toHaveBeenCalledWith(
            'failed to kill orphan browser pid=102 (may already be gone)',
        );
        expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('preserves saved state and removes its private temporary directory when rename fails', async () => {
        setPlatform('darwin');
        const dataDir = '/tmp/cdp-profile';
        const savedState = { pid: 500, port: 9000, users: [], createdAt: 1 };
        files.set(join(dataDir, '.cdp-state.json'), JSON.stringify(savedState));
        vi.mocked(rename).mockRejectedValueOnce(new Error('rename failed'));

        const pending = acquireBrowser(
            dataDir,
            '/browser',
            [],
            10000,
            logger,
            'https://example.com',
        );
        const rejected = expect(pending).rejects.toThrow('rename failed');
        await vi.advanceTimersByTimeAsync(1000);
        await rejected;

        expect(state(dataDir)).toEqual(savedState);
        const temporaryDir = join(dataDir, '.cdp-state-test');
        expect(writeFile).toHaveBeenCalledWith(
            join(temporaryDir, '.cdp-state.json'),
            expect.any(String),
            { flag: 'wx', mode: 0o600 },
        );
        expect(rm).toHaveBeenCalledWith(temporaryDir, { recursive: true, force: true });
    });
});
