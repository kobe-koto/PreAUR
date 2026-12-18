import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildCommandPlan, buildPackage, buildProcessEnvPairs } from '../src/builder.ts';
import { envAssignments, envPairsToRecord } from '../src/env.ts';
import { ChrootPool, chrootWorkerNames } from '../src/chroot_pool.ts';

const tmpDirs: string[] = [];

async function makeBuilder(exitCode: number, name = 'extra-x86_64-build'): Promise<string> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'preaur-builder-'));
    tmpDirs.push(directory);
    const executable = path.join(directory, name);
    await fs.writeFile(executable, `#!/bin/sh\nexit ${exitCode}\n`, { mode: 0o755 });
    return executable;
}

afterEach(async () => {
    while (tmpDirs.length) {
        await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
    }
});

describe('buildPackage cleanup', () => {
    for (const exitCode of [0, 7]) {
        test(`awaits chroot cleanup after the builder exits with ${exitCode}`, async () => {
            const builder = await makeBuilder(exitCode);
            const pkgDir = path.dirname(builder);
            const calls: string[][] = [];
            const build = buildPackage({ builder, pkgDir, chrootWorker: 'preaur-preaur-worker-1' }, {
                cleanupBuildChroot: async (command, worker, cwd) => {
                    await Promise.resolve();
                    calls.push([command, worker, cwd!]);
                },
            });
            if (exitCode === 0) {
                await build;
            } else {
                await expect(build).rejects.toThrow('Build failed with exit code 7');
            }
            expect(calls).toEqual([[builder, 'preaur-preaur-worker-1', pkgDir]]);
        });
    }

    for (const exitCode of [0, 7]) {
        test(`does not replace build result ${exitCode} when cleanup fails`, async () => {
            const builder = await makeBuilder(exitCode);
            const warning = spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const build = buildPackage({ builder, pkgDir: path.dirname(builder), chrootWorker: 'preaur-preaur-worker-1' }, {
                    cleanupBuildChroot: async () => { throw new Error('cleanup denied'); },
                });
                if (exitCode === 0) {
                    await build;
                } else {
                    await expect(build).rejects.toThrow('Build failed with exit code 7');
                }
                expect(warning).toHaveBeenCalledWith(expect.stringContaining('cleanup denied'));
            } finally {
                warning.mockRestore();
            }
        });
    }

    test('does not clean chroots for non-devtools builds', async () => {
        const builder = await makeBuilder(0, 'makepkg');
        let cleaned = false;
        await buildPackage({ builder, pkgDir: path.dirname(builder), chrootWorker: 'preaur-preaur-worker-1' }, {
            cleanupBuildChroot: async () => { cleaned = true; },
        });
        expect(cleaned).toBe(false);
    });
});

describe('buildCommandPlan', () => {
    test('passes devtools options to makechrootpkg without unsupported makepkg config flags', () => {
        const plan = buildCommandPlan('extra-x86_64-build', {
            chrootWorker: 'preaur-0',
            dummyPkgs: ['/tmp/demo-dep.pkg.tar.zst'],
            chrootPacmanConfig: '/tmp/preaur-pacman.conf',
        });

        expect(plan).toEqual({
            cmd: 'extra-x86_64-build',
            args: ['--', '-l', 'preaur-0', '-u', '-D', '/tmp/preaur-pacman.conf:/etc/pacman.conf', '-I', '/tmp/demo-dep.pkg.tar.zst'],
            isDevtoolsBuild: true,
        });
        expect(plan.args).not.toContain('-M');
    });

    test('mounts the toolchain drop-in into the chroot makepkg.conf.d', () => {
        const plan = buildCommandPlan('extra-x86_64-build', {
            chrootWorker: 'preaur-0',
            toolchainDropIn: '/work/demo/makepkg-toolchain.conf',
        });

        expect(plan.args).toEqual([
            '--', '-l', 'preaur-0',
            '-D', '/work/demo/makepkg-toolchain.conf:/etc/makepkg.conf.d/zz-preaur-toolchain.conf',
        ]);
    });

    test('rejects toolchain options for non-devtools builders', () => {
        expect(() => buildCommandPlan('makepkg --syncdeps', {
            toolchainDropIn: '/work/demo/makepkg-toolchain.conf',
        })).toThrow(/devtools \*-build builder/);
    });

    test('passes dependency packages directly to non-devtools builders', () => {
        const plan = buildCommandPlan('makepkg --syncdeps', {
            dummyPkgs: ['/tmp/demo-dep.pkg.tar.zst'],
        });

        expect(plan).toEqual({
            cmd: 'makepkg',
            args: ['--syncdeps', '-I', '/tmp/demo-dep.pkg.tar.zst'],
            isDevtoolsBuild: false,
        });
    });

    test('ignores chroot pacman config for non-devtools builders', () => {
        const plan = buildCommandPlan('makepkg --syncdeps', {
            chrootPacmanConfig: '/tmp/preaur-pacman.conf',
        });

        expect(plan).toEqual({
            cmd: 'makepkg',
            args: ['--syncdeps'],
            isDevtoolsBuild: false,
        });
    });
});

describe('buildProcessEnvPairs', () => {
    test('keeps makepkg settings in env for non-devtools builders', () => {
        const pairs = buildProcessEnvPairs(
            [
                ['SRCDEST', '/work/demo/srcdest'],
                ['SRCPKGDEST', '/work/demo/srcpkgdest'],
                ['LOGDEST', '/work/demo/logdest'],
                ['BUILDDIR', '/work/demo/builddir'],
                ['PKGDEST', '/work/demo/pkgdest'],
            ],
            { nproc: 4, packager: 'PreAUR <preaur@example.test>', devtoolsBuild: false }
        );
        const env = envPairsToRecord(pairs);

        expect(env.SRCDEST).toBe('/work/demo/srcdest');
        expect(env.SRCPKGDEST).toBe('/work/demo/srcpkgdest');
        expect(env.MAKEFLAGS).toBe('-j4');
        expect(env.COMPRESSZST).toBe('zstd -c -T4 -');
        expect(env.PACKAGER).toBe('PreAUR <preaur@example.test>');
    });

    test('passes host-side package paths through devtools env', () => {
        const pairs = buildProcessEnvPairs(
            [
                ['SRCDEST', '/work/demo/srcdest'],
                ['SRCPKGDEST', '/work/demo/srcpkgdest'],
                ['LOGDEST', '/work/demo/logdest'],
                ['BUILDDIR', '/work/demo/builddir'],
                ['PKGDEST', '/work/demo/pkgdest'],
                ['CUSTOM_FLAG', 'kept'],
            ],
            { nproc: 4, packager: 'PreAUR <preaur@example.test>', devtoolsBuild: true }
        );
        const env = envPairsToRecord(pairs);

        expect(env.CUSTOM_FLAG).toBe('kept');
        expect(env.SRCDEST).toBe('/work/demo/srcdest');
        expect(env.SRCPKGDEST).toBe('/work/demo/srcpkgdest');
        expect(env.LOGDEST).toBe('/work/demo/logdest');
        expect(env.PKGDEST).toBe('/work/demo/pkgdest');
        expect(env.MAKEFLAGS).toBe('-j4');
        expect(env.NPROC).toBe('4');
        expect(env.PACKAGER).toBe('PreAUR <preaur@example.test>');
        expect(env.BUILDDIR).toBeUndefined();
        expect(env.COMPRESSZST).toBeUndefined();
    });

    test('renders explicit env assignments for spawn', () => {
        const pairs = buildProcessEnvPairs(
            [
                ['PKGDEST', '/work/demo/pkgdest'],
                ['PACKAGER', 'old value'],
            ],
            { nproc: 4, packager: 'PreAUR <preaur@example.test>', devtoolsBuild: false }
        );

        expect(envAssignments(pairs)).toContain('PKGDEST=/work/demo/pkgdest');
        expect(envAssignments(pairs)).toContain('PACKAGER=PreAUR <preaur@example.test>');
        expect(envAssignments(pairs)).not.toContain('PACKAGER=old value');
    });
});

describe('chroot worker names', () => {
    test('keep the previous names without an instance', () => {
        expect(chrootWorkerNames(2, 'preaur')).toEqual(['preaur-preaur-worker-1', 'preaur-preaur-worker-2']);
        expect(chrootWorkerNames(1, 'preaur', '')).toEqual(['preaur-preaur-worker-1']);
    });

    test('include the instance so processes of the same user use separate copies', () => {
        expect(chrootWorkerNames(2, 'preaur', 'extra')).toEqual(['preaur-preaur-extra-worker-1', 'preaur-preaur-extra-worker-2']);
    });

    test('reduce the instance to characters safe in a path', () => {
        expect(chrootWorkerNames(1, 'preaur', 'a/b c')).toEqual(['preaur-preaur-a_b_c-worker-1']);
        expect(chrootWorkerNames(1, 'preaur', '..')).toEqual(['preaur-preaur-_-worker-1']);
    });

    test('ChrootPool hands out the instance names', async () => {
        const pool = new ChrootPool(1, 'extra');
        expect(await pool.acquire()).toMatch(/-preaur-extra-worker-1$/);
    });

    test('makes a worker available to the next build after release', async () => {
        const pool = new ChrootPool(1, 'extra');
        const worker = await pool.acquire();
        const next = pool.acquire();
        pool.release(worker);
        expect(await next).toBe(worker);
    });
});
