import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
const require = createRequire(import.meta.url);
const supported = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4'];
export function assertNativeHost() {
    // Resolve from the host installation's own copy: a profile may still hold an
    // older peer copy of tool-subagent for another plugin, and bare resolution
    // from this package can land on that stale copy instead of the running host.
    const subagentManifest = require.resolve('@deepseek-ai/dsh-subagent/package.json');
    const target = JSON.parse(readFileSync(subagentManifest, 'utf8')).version;
    if (!supported.includes(target))
        throw new Error(`Unsupported DSH subagent version: ${target}`);
    const scopeDir = dirname(dirname(subagentManifest));
    for (const name of ['tool-subagent', 'tool-subagent-control']) {
        const { version } = JSON.parse(readFileSync(join(scopeDir, `dsh-${name}`, 'package.json'), 'utf8'));
        if (version !== target)
            throw new Error(`Native collaboration requires DSH ${target}. Found ${name} ${version}.`);
    }
    const entry = require.resolve('@deepseek-ai/dsh-subagent');
    const digest = createHash('sha256').update(readFileSync(entry)).digest('hex');
    if (digest !== '08166fa893b8634cc4f1ff4554251aefb8bdd25623ae2479f950c31475745509') {
        throw new Error(`Unsupported DSH ${target} subagent implementation: ${digest}`);
    }
}
