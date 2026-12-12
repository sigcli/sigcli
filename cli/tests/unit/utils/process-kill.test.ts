import { execFileSync, type ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { killPid, killProcess, killProcessTree } from '../../../src/utils/process-kill.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const exec = vi.mocked(execFileSync);

beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.spyOn(process, 'kill').mockReturnValue(true);
});

afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('process termination subprocesses', () => {
    it('uses taskkill with separate force, tree and PID arguments for every Windows API', () => {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        const child = { pid: 1234, killed: false, kill: vi.fn() } as unknown as ChildProcess;
        killProcess(child);
        killPid(2345);
        killProcessTree(3456);

        expect(exec.mock.calls).toEqual([
            ['taskkill', ['/F', '/T', '/PID', '1234'], { stdio: 'ignore' }],
            ['taskkill', ['/F', '/T', '/PID', '2345'], { stdio: 'ignore' }],
            ['taskkill', ['/F', '/T', '/PID', '3456'], { stdio: 'ignore' }],
        ]);
        expect(child.kill).not.toHaveBeenCalled();
    });

    it('terminates Unix children before killing their parent even when pkill finds none', () => {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        exec.mockImplementation(() => {
            throw new Error('no children');
        });
        killProcessTree(3456);

        expect(exec).toHaveBeenCalledWith('pkill', ['-P', '3456'], { stdio: 'ignore' });
        expect(process.kill).toHaveBeenNthCalledWith(1, 3456, 0);
        expect(process.kill).toHaveBeenNthCalledWith(2, 3456, 'SIGKILL');
        expect(exec.mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(process.kill).mock.invocationCallOrder[1],
        );
    });

    it('retains Unix graceful termination and its timed force-kill fallback', async () => {
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        const child = { pid: 1234, killed: false, kill: vi.fn() } as unknown as ChildProcess;
        killProcess(child, 100);
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
        await vi.advanceTimersByTimeAsync(100);
        expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
        expect(exec).not.toHaveBeenCalled();
    });

    it('ignores taskkill failure when the Windows process has already exited', () => {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        exec.mockImplementation(() => {
            throw new Error('already gone');
        });
        killPid(2345);
        expect(exec).toHaveBeenCalledWith('taskkill', ['/F', '/T', '/PID', '2345'], {
            stdio: 'ignore',
        });
    });
});
