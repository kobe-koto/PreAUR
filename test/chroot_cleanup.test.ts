import { afterEach, describe, expect, test } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { CHROOT_CLEANUP_SCRIPT, resolveBuildChrootCopy } from '../src/chroot_cleanup.ts';

const execFileAsync = promisify(execFile);
const tmpDirs: string[] = [];
const worker = 'preaur-preaur-example-worker-1';

async function makeCopy(): Promise<string> {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'preaur-chroot-cleanup-'));
    tmpDirs.push(baseDir);
    const copyDir = path.join(baseDir, worker);
    await fs.mkdir(path.join(copyDir, 'build'), { recursive: true });
    await fs.writeFile(path.join(copyDir, 'build', 'leftover'), 'build output');
    await fs.writeFile(`${copyDir}.lock`, '');
    return copyDir;
}

async function cleanCopy(copyDir: string, env: NodeJS.ProcessEnv = process.env) {
    return execFileAsync('bash', ['-c', CHROOT_CLEANUP_SCRIPT, 'preaur-clean-chroot', copyDir], { env });
}

afterEach(async () => {
    while (tmpDirs.length) {
        await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
    }
});

describe('resolveBuildChrootCopy', () => {
    test('resolves only the named worker, never the pristine root', () => {
        expect(resolveBuildChrootCopy('extra-x86_64-build', worker)).toBe(`/var/lib/archbuild/extra-x86_64/${worker}`);
        expect(resolveBuildChrootCopy('/usr/bin/multilib-build', worker)).toBe(`/var/lib/archbuild/multilib-x86_64/${worker}`);
        expect(resolveBuildChrootCopy('multilib-testing-build', worker)).toBe(`/var/lib/archbuild/multilib-testing-x86_64/${worker}`);
        expect(resolveBuildChrootCopy('makepkg --syncdeps', worker)).toBeUndefined();
    });

    test('honors archbuild custom roots and the build working directory', () => {
        expect(resolveBuildChrootCopy('extra-x86_64-build -c -r /srv/chroots', worker)).toBe(`/srv/chroots/extra-x86_64/${worker}`);
        expect(resolveBuildChrootCopy('extra-x86_64-build -r../chroots', worker, '/srv/pkg')).toBe(`/srv/chroots/extra-x86_64/${worker}`);
    });

    test('refuses unsafe worker names, targets and ambiguous arguments', () => {
        for (const name of ['', 'root', '.', '..', '../root', `${worker}/../root`, `${worker}\n`]) {
            expect(() => resolveBuildChrootCopy('extra-x86_64-build', name)).toThrow('invalid chroot worker');
        }
        expect(() => resolveBuildChrootCopy('extra-x86_64-build -r', worker)).toThrow('Missing archbuild directory');
        expect(() => resolveBuildChrootCopy('extra-x86_64-build -- -l other', worker)).toThrow('Cannot safely determine');
        expect(() => resolveBuildChrootCopy('..-x86_64-build', worker)).toThrow('Invalid devtools build target');
    });
});

describe('chroot cleanup', () => {
    test('deletes a regular copy and its build tree but preserves the lock inode', async () => {
        const copyDir = await makeCopy();
        const lockInode = (await fs.stat(`${copyDir}.lock`)).ino;
        const { stdout } = await cleanCopy(copyDir);
        expect(stdout).toContain('__PREAUR_CHROOT_REMOVED__');
        await expect(fs.stat(copyDir)).rejects.toThrow();
        expect((await fs.stat(`${copyDir}.lock`)).ino).toBe(lockInode);
        expect((await cleanCopy(copyDir)).stdout).toBe('');
    });

    test('does not follow symlinks inside the copy', async () => {
        const copyDir = await makeCopy();
        const outsideFile = path.join(path.dirname(copyDir), 'keep');
        await fs.writeFile(outsideFile, 'keep');
        await fs.symlink(outsideFile, path.join(copyDir, 'build', 'link'));
        await cleanCopy(copyDir);
        expect(await fs.readFile(outsideFile, 'utf8')).toBe('keep');
    });

    test('refuses a symlink copy or a symlinked parent', async () => {
        const copyDir = await makeCopy();
        const link = `${copyDir}-link`;
        await fs.symlink(copyDir, link);
        await fs.writeFile(`${link}.lock`, '');
        await expect(cleanCopy(link)).rejects.toThrow('unsafe chroot path');
        const parentLink = `${path.dirname(copyDir)}-link`;
        tmpDirs.push(parentLink);
        await fs.symlink(path.dirname(copyDir), parentLink);
        await expect(cleanCopy(path.join(parentLink, worker))).rejects.toThrow('unsafe chroot path');
        expect(await fs.readFile(path.join(copyDir, 'build', 'leftover'), 'utf8')).toBe('build output');
    });

    test('refuses missing or symlinked lock files', async () => {
        const copyDir = await makeCopy();
        await fs.rm(`${copyDir}.lock`);
        await expect(cleanCopy(copyDir)).rejects.toThrow('Missing or unsafe chroot lock');
        await fs.symlink(path.join(copyDir, 'build', 'leftover'), `${copyDir}.lock`);
        await expect(cleanCopy(copyDir)).rejects.toThrow('Missing or unsafe chroot lock');
        expect(await fs.stat(copyDir).then(stat => stat.isDirectory())).toBe(true);
    });

    test('does not delete a copy held by another build or wait for its lock', async () => {
        const copyDir = await makeCopy();
        const holder = spawn('bash', ['-c', 'exec 9< "$1.lock"; flock -x 9; echo ready; read -r release', 'lock-holder', copyDir], {
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const closed = new Promise<void>(resolve => holder.on('close', () => resolve()));
        try {
            await new Promise<void>((resolve, reject) => {
                holder.stdout!.once('data', () => resolve());
                holder.once('error', reject);
                holder.once('exit', () => reject(new Error('Lock holder exited before acquiring the lock')));
            });
            await expect(cleanCopy(copyDir)).rejects.toMatchObject({ code: 75 });
            expect(await fs.stat(copyDir).then(stat => stat.isDirectory())).toBe(true);
        } finally {
            holder.stdin!.end('release\n');
            await closed;
        }
        await cleanCopy(copyDir);
    });

    test('refuses nested mounts before deleting anything', async () => {
        const copyDir = await makeCopy();
        const binDir = path.join(path.dirname(copyDir), 'bin');
        await fs.mkdir(binDir);
        await fs.writeFile(path.join(binDir, 'findmnt'), '#!/bin/sh\nprintf "%s\\n" "$PREAUR_TEST_MOUNT"\n', { mode: 0o755 });
        await expect(cleanCopy(copyDir, {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            PREAUR_TEST_MOUNT: `${copyDir}/build/mounted`,
        })).rejects.toThrow('Refusing to remove mounted chroot');
        expect(await fs.stat(path.join(copyDir, 'build', 'leftover')).then(stat => stat.isFile())).toBe(true);
    });
});
