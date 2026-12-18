import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { resolveDevtoolsBuildTarget } from './chroot_pacman.ts';

const execFileAsync = promisify(execFile);

export const CHROOT_CLEANUP_SCRIPT = [
    'set -euo pipefail',
    'copydir=$1',
    'shift',
    '[[ -e "$copydir" || -L "$copydir" ]] || exit 0',
    '[[ -f "$copydir.lock" && ! -L "$copydir.lock" ]] || { echo "Missing or unsafe chroot lock" >&2; exit 1; }',
    'exec 9< "$copydir.lock"',
    'flock --exclusive --nonblock --conflict-exit-code 75 9',
    '[[ -e "$copydir" || -L "$copydir" ]] || exit 0',
    '[[ -d "$copydir" && ! -L "$copydir" && $(realpath -e -- "$copydir") == "$copydir" ]] || { echo "Refusing unsafe chroot path" >&2; exit 1; }',
    'mounts=$(findmnt --raw --noheadings --output TARGET)',
    'while IFS= read -r target; do',
    '  if [[ "$target" == "$copydir" || "$target" == "$copydir/"* ]]; then',
    '    echo "Refusing to remove mounted chroot: $target" >&2',
    '    exit 1',
    '  fi',
    'done <<< "$mounts"',
    'if [[ $(stat -f -c %T -- "$copydir") == btrfs && $(stat -c %i -- "$copydir") == 256 ]]; then',
    '  "$@" /usr/bin/btrfs subvolume delete --recursive -- "$copydir"',
    'else',
    '  "$@" /usr/bin/rm --recursive --force --one-file-system -- "$copydir"',
    'fi',
    'printf "%s\\n" __PREAUR_CHROOT_REMOVED__',
].join('\n');

export function resolveBuildChrootCopy(builder: string, worker: string, cwd: string = process.cwd()): string | undefined {
    const [command, ...args] = builder.split(' ');
    const target = command ? resolveDevtoolsBuildTarget(command) : undefined;
    if (!target) return undefined;
    if (worker.trim() !== worker || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*-worker-[1-9][0-9]*$/.test(worker)) {
        throw new Error(`Refusing to clean invalid chroot worker name: ${worker}`);
    }

    let baseDir = '/var/lib/archbuild';
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (!arg || arg === '-c') continue;
        if (arg === '-r') {
            const directory = args[++index];
            if (!directory) throw new Error('Missing archbuild directory after -r');
            baseDir = directory;
        } else if (arg.startsWith('-r') && arg.length > 2) {
            baseDir = arg.slice(2);
        } else {
            throw new Error(`Cannot safely determine the chroot copy for builder: ${builder}`);
        }
    }

    if (![target.repo, target.arch].every(segment => segment.trim() === segment && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment))) {
        throw new Error(`Invalid devtools build target: ${command}`);
    }
    return path.resolve(cwd, baseDir, `${target.repo}-${target.arch}`, worker);
}

export async function cleanupBuildChroot(builder: string, worker: string, cwd: string = process.cwd()): Promise<void> {
    const copyDir = resolveBuildChrootCopy(builder, worker, cwd);
    if (!copyDir) return;
    const sudo = typeof process.getuid === 'function' && process.getuid() !== 0;
    try {
        const { stdout } = await execFileAsync('bash', [
            '-c', CHROOT_CLEANUP_SCRIPT, 'preaur-clean-chroot', copyDir,
            ...(sudo ? ['sudo', '-n', '--'] : []),
        ]);
        if (stdout.includes('__PREAUR_CHROOT_REMOVED__')) {
            console.log(`[Builder] Removed chroot copy ${copyDir}`);
        }
    } catch (error: any) {
        if (error.code === 75) {
            console.warn(`[Builder] Chroot copy ${copyDir} is in use; leaving cleanup to its current build.`);
            return;
        }
        throw error;
    }
}
