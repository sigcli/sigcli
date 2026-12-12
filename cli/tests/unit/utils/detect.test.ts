import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { detectNativeBrowsers, findNativeBrowser } from '../../../src/utils/detect-native.js';
import { findChannelBrowser } from '../../../src/utils/detect.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('node:fs', () => ({
    default: { existsSync: vi.fn() },
    existsSync: vi.fn(),
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const exec = vi.mocked(execFileSync);

beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.spyOn(os, 'platform').mockReturnValue('linux');
});

afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    vi.restoreAllMocks();
});

describe('browser detection subprocesses', () => {
    it('looks up a channel using an executable argument rather than a shell command', () => {
        expect(findChannelBrowser('chrome')).toBe('google-chrome');
        expect(exec).toHaveBeenCalledWith('which', ['google-chrome'], { stdio: 'ignore' });

        exec.mockImplementationOnce(() => {
            throw new Error('not found');
        });
        expect(findChannelBrowser('msedge')).toBeNull();
        expect(exec).toHaveBeenLastCalledWith('which', ['microsoft-edge'], { stdio: 'ignore' });
    });

    it('does not execute an unknown or hostile channel name', () => {
        expect(findChannelBrowser('chrome; touch /tmp/unexpected')).toBeNull();
        expect(exec).not.toHaveBeenCalled();
        expect(fs.existsSync).not.toHaveBeenCalled();
    });

    it('keeps Chrome before Edge and uses the first successful binary for each browser', () => {
        exec.mockImplementation((_file, args) => {
            switch (args?.[0]) {
                case 'google-chrome':
                    throw new Error('not installed');
                case 'google-chrome-stable':
                    return '/opt/Chrome \'";$()/chrome\n';
                case 'microsoft-edge':
                    return '/opt/edge\n';
                default:
                    return '/opt/edge-stable\n';
            }
        });

        expect(detectNativeBrowsers()).toEqual([
            { name: 'chrome', execPath: '/opt/Chrome \'";$()/chrome' },
            { name: 'msedge', execPath: '/opt/edge' },
        ]);
        expect(exec.mock.calls.map(([file, args]) => [file, args])).toEqual([
            ['which', ['google-chrome']],
            ['which', ['google-chrome-stable']],
            ['which', ['microsoft-edge']],
            ['which', ['microsoft-edge-stable']],
        ]);
        expect(findNativeBrowser('msedge')).toEqual({ name: 'msedge', execPath: '/opt/edge' });
    });

    it('returns no native browser when every lookup fails or is empty', () => {
        exec.mockReturnValue('');
        expect(findNativeBrowser()).toBeNull();
        exec.mockImplementation(() => {
            throw new Error('which unavailable');
        });
        expect(detectNativeBrowsers()).toEqual([]);
    });
});
