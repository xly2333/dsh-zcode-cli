/**
 * Environment bootstrap (2026-11-17 固化)。
 *
 * 把"启动 DSH 的宿主必须手工准备的环境"收敛成插件加载时的一次自举:
 *  1. 契约五项(ZCODE_HOME / ZCODE_DATA_BASE_DIR / BUILTIN / PERSONAL)自动推导;
 *  2. CLI 专用个人配置派生(过滤指向本地回环桥的 provider,补 defaultModelSelection);
 *  3. ZCode 桌面安装目录发现(显式环境变量 → 卸载注册表 → 标准安装位置);
 *  4. 桌面端官方管道名枚举(\\.\pipe\)。配套令牌由桌面端按会话签发,
 *     只在宿主显式提供时使用,不从任何其他进程读取。
 *
 * 全部幂等:已有值一律保留,只补缺。唯一的例外是桌面端自管缓存的旧快照
 * (见 refreshedBuiltinConfig)。写 process.env 仅影响本进程与
 * 由此 spawn 的 CLI 子进程,不写注册表、不动桌面端。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';

function nonEmpty(value) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
let loggerRef = null;
function say(message) {
    if (loggerRef) loggerRef(message);
    else console.log(`[zcode-bootstrap] ${message}`);
}

/** 发现最新的 zcode-builtin.json(DSH 的 runtime provider 目录)。 */
export function discoverBuiltinConfig() {
    const root = join(process.env.ZCODE_DATA_BASE_DIR ?? homedir(), '.zcode', 'v2', 'runtime', 'provider');
    let best = null;
    try {
        for (const arch of readdirSync(root)) {
            const archDir = join(root, arch);
            for (const ver of readdirSync(archDir)) {
                const verDir = join(archDir, ver);
                for (const ep of readdirSync(verDir)) {
                    const candidate = join(verDir, ep, 'zcode-builtin.json');
                    if (!existsSync(candidate))
                        continue;
                    const st = statSafe(candidate);
                    if (st && (best === null || st.mtimeMs > best.mtimeMs))
                        best = { path: candidate, mtimeMs: st.mtimeMs };
                }
            }
        }
    }
    catch {
        return undefined;
    }
    return best?.path;
}

/**
 * 桌面端当前引擎版本(ZCODE_APP_VERSION 推导,2026-11-18)。
 *
 * 桌面链启动时由桌面把自身版本注入进程环境,CLI 用它构造 x-zcode-app-version;
 * DSH 脱离桌面链启动(手动拉起/计划任务)时环境里没有,CLI 回退到旧 bundle 的
 * 构建版本号(0.17.1),zcode.z.ai 会以 3012 "client not supported" 拒绝。
 *
 * 推导信号:活跃快照版本目录名——桌面持续刷新活跃快照的
 * zcode-builtin-refresh.json(其 mtime 始终跟随桌面升级),取其所属版本目录;
 * 无 refresh 信号时退回最高 semver 版本目录(排除 0.0.0-dev 等开发快照)。
 */
function discoverAppVersion() {
    const root = join(process.env.ZCODE_DATA_BASE_DIR ?? homedir(), '.zcode', 'v2', 'runtime', 'provider');
    let best = null;
    const versions = [];
    try {
        for (const arch of readdirSync(root)) {
            const archDir = join(root, arch);
            for (const ver of readdirSync(archDir)) {
                if (!/^(\d+\.\d+\.\d+)$/.test(ver))
                    continue;
                versions.push(ver);
                const verDir = join(archDir, ver);
                for (const ep of readdirSync(verDir)) {
                    const st = statSafe(join(verDir, ep, 'zcode-builtin-refresh.json'));
                    if (st && (best === null || st.mtimeMs > best.mtimeMs))
                        best = { ver, mtimeMs: st.mtimeMs };
                }
            }
        }
    }
    catch {
        return undefined;
    }
    if (best)
        return best.ver;
    versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return versions[0];
}
function statSafe(path) {
    try {
        const st = statSync(path);
        return { mtimeMs: st.mtimeMs };
    }
    catch {
        return null;
    }
}

/**
 * 从桌面版个人供应商配置派生 CLI 专用配置:
 * 过滤所有 baseUrl 指向本地回环桥的 provider(避免 CLI 的模型请求打回 DSH
 * 形成递归),并确保 defaultModelSelection 指向 GLM-5.3-Flash。
 * 结果缓存到 <DSH_HOME>/zcode-provider/provider_config.cli.json,
 * 源文件变更(revision/mtime)时重新派生。
 */
function deriveCliProviderConfig(logger) {
    const source = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE_SOURCE
        ?? join(process.env.ZCODE_DATA_BASE_DIR ?? homedir(), '.zcode', 'v2', 'provider_config.json');
    if (!existsSync(source))
        return undefined;
    const outDir = join(nonEmpty(process.env.DSH_HOME) ?? homedir(), 'zcode-provider');
    const outPath = join(outDir, 'provider_config.cli.json');
    const stampPath = `${outPath}.source-stamp`;
    try {
        const st = statSync(source);
        // :v2 = 2026-11-19 派生逻辑升位(contextWindow 修正),旧格式 stamp 必失配,
        // 强制对已存在的派生副本重派生一次,自愈其中的 400k 错值。
        const stamp = `${st.size}:${st.mtimeMs}:v2`;
        if (existsSync(outPath) && existsSync(stampPath) && readFileSync(stampPath, 'utf8') === stamp) {
            return outPath; // 未变化,直接复用
        }
        const raw = readFileSync(source, 'utf8').replace(/^\uFEFF/, '');
        const doc = JSON.parse(raw);
        const rules = doc.config?.providerConfigRules?.providerRules;
        if (Array.isArray(rules)) {
            doc.config.providerConfigRules.providerRules = rules.filter((rule) => {
                const base = rule?.config?.api?.baseUrl ?? '';
                return !/127\.0\.0\.1|localhost|\[::1\]/.test(String(base)); // 剔除本地桥
            });
        }
        const order = Array.isArray(doc.config?.providerOrder) ? doc.config.providerOrder : [];
        doc.config.providerOrder = order.filter((id) => {
            const rule = (doc.config.providerConfigRules.providerRules ?? []).find(r => r.providerId === id);
            return rule !== undefined || !/deepseek/i.test(String(id)); // 本地桥 id 一并剔出顺序表
        });
        doc.config.defaultModelSelection = { providerId: 'glm', modelId: 'GLM-5.3-Flash' };
        // CLI 侧模型元数据修正(2026-11-19):派生副本曾出现 GLM-5.3-Flash
        // contextWindow=400000 的孤例错值(桌面源为 1000000,服务端实测 819037 tokens
        // 可通过,与 1M 真实窗口吻合)。这里对 start-plan 路由的 GLM 模型显式对齐
        // 桌面源声明;stamp 版本升位(:v2)让旧错值在下次 bootstrap 时被重派生自愈。
        try {
            const modelRules = doc.config?.modelConfigRules?.providerModelRules;
            if (Array.isArray(modelRules)) {
                for (const rule of modelRules) {
                    if (rule?.modelId === 'GLM-5.3-Flash' && rule?.providerId === 'account:zai-start-plan') {
                        rule.config = rule.config ?? {};
                        rule.config.properties = rule.config.properties ?? {};
                        if (rule.config.properties.contextWindow !== 1000000) {
                            logger?.('glm contextWindow corrected: ' + rule.config.properties.contextWindow + ' -> 1000000');
                            rule.config.properties.contextWindow = 1000000;
                        }
                    }
                }
            }
        }
        catch (error) {
            logger?.('glm contextWindow correction failed: ' + String(error?.message ?? error));
        }
        mkdirSync(outDir, { recursive: true });
        writeFileSync(outPath, JSON.stringify(doc, null, 2), 'utf8');
        writeFileSync(stampPath, stamp, 'utf8');
        logger?.('cli provider config derived: ' + outPath);
        return outPath;
    }
    catch (error) {
        logger?.('cli provider config derivation failed: ' + String(error?.message ?? error));
        return undefined;
    }
}

/** 枚举桌面端官方管道名(桌面运行时才存在)。 */
export function discoverOfficialPipe() {
    try {
        const hits = readdirSync('\\\\.\\pipe\\').filter((n) => n.startsWith('zcode-official-'));
        return hits.length > 0 ? `\\\\.\\pipe\\${hits[0]}` : undefined;
    }
    catch {
        return undefined;
    }
}

/**
 * 桌面官方管道的会话令牌:只在宿主显式提供时返回。
 *
 * 桌面端为它自己拉起的每个会话签发一枚令牌;DSH 不是桌面端的会话,没有可用的
 * 令牌,需要官方插件命令(如站点发布)的部署由操作者在 DSH 进程环境里提供。
 */
export function discoverOfficialPipeToken() {
    return nonEmpty(process.env.ZCODE_OFFICIAL_ENDPOINT_TOKEN);
}

/** CLI 入口在安装目录里的相对位置(两种已发布的目录布局)。 */
const CLI_ENTRY_LAYOUTS = [['resources', 'glm', 'zcode.cjs'], ['cli', 'resources', 'glm', 'zcode.cjs']];
/** Windows 卸载注册表根;安装器在这里登记安装目录(HKCU = 当前用户安装)。 */
const UNINSTALL_ROOTS = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
];
/** `reg query` 重定向输出可能使用的代码页;解码结果一律用文件存在性验证。 */
const REGISTRY_ENCODINGS = ['utf-8', 'gbk', 'shift-jis', 'euc-kr', 'big5'];
const REGISTRY_TIMEOUT_MS = 4_000;
let installDirCache;

/** Electron 安装器的默认安装位置(per-user 在前)。 */
export function standardInstallDirs(env = process.env) {
    return [
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'ZCode'),
        env.ProgramFiles && join(env.ProgramFiles, 'ZCode'),
        env['ProgramFiles(x86)'] && join(env['ProgramFiles(x86)'], 'ZCode'),
    ].filter(dir => typeof dir === 'string' && dir.length > 0);
}

/** 安装目录里的 CLI 入口;布局不符或目录不存在时为 undefined。 */
export function zcodeCliEntry(dir, exists = existsSync) {
    if (typeof dir !== 'string' || dir.trim().length === 0)
        return undefined;
    const base = dir.replace(/[\\/]+$/, '');
    for (const part of CLI_ENTRY_LAYOUTS) {
        const entry = join(base, ...part);
        if (exists(entry))
            return entry;
    }
    return undefined;
}

function runRegistryQuery(args) {
    // 绝对路径:宿主进程的 PATH 不一定含 System32。
    const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    return execFileSync(reg, args, { encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'], timeout: REGISTRY_TIMEOUT_MS, windowsHide: true });
}

/**
 * `reg query` 输出里的键名行,按出现顺序去重。
 *
 * 查询参数可以用短根名(`HKCU\…`),输出里 reg.exe 一律写全名(`HKEY_CURRENT_USER\…`);
 * 两种拼写都认,随后按输出里的原样键名回查。
 */
function registryKeys(output) {
    const keys = [];
    for (const line of output.toString('latin1').split(/\r?\n/)) {
        const key = line.trim();
        if (/^(HKEY_[A-Z_]+|HKCU|HKLM|HKCR|HKU|HKCC)\\/i.test(key) && !keys.includes(key))
            keys.push(key);
    }
    return keys;
}

/** 名为 `name` 的 `REG_SZ` 值,保留原始字节:控制台代码页未知,解码交给调用方验证。 */
function registryStringValues(output, name) {
    // latin1 是逐字节映射,字符串下标与缓冲区偏移一一对应。
    const text = output.toString('latin1');
    const values = [];
    const pattern = new RegExp('^\\s*' + name + '\\s+REG_SZ[ \\t]*', 'gm');
    for (const match of text.matchAll(pattern)) {
        let end = text.indexOf('\n', match.index + match[0].length);
        if (end < 0)
            end = text.length;
        while (end > match.index + match[0].length && text[end - 1] === '\r')
            end--;
        values.push(output.subarray(match.index + match[0].length, end));
    }
    return values;
}

/** 把一段未知代码页的注册表字符串解码成候选路径(去重,顺序尝试)。 */
function decodeCandidates(bytes) {
    const values = [];
    for (const encoding of REGISTRY_ENCODINGS) {
        let value;
        try {
            value = new TextDecoder(encoding, { fatal: true }).decode(bytes).trim();
        }
        catch {
            continue; // 不是这种编码,或运行时没有该编码的支持。
        }
        if (value.length > 0 && !values.includes(value))
            values.push(value);
    }
    return values;
}

/**
 * 安装器登记的 ZCode 安装目录,只返回含 CLI 入口的。
 *
 * 自定义安装目录(例如 `F:\app\zcode`)只记录在卸载注册表里,任何标准位置探测
 * 都猜不到。先按 `ZCode` 搜索数据项定位条目,再读它的 `InstallLocation`。
 *
 * @param deps - 注入点:`run` 执行 reg.exe,`exists` 校验入口文件,`roots` 是注册表根。
 * @returns 安装目录,按登记顺序;没有可用的条目时为空数组。
 */
export function registeredZcodeInstallDirs({ run = runRegistryQuery, exists = existsSync, roots = UNINSTALL_ROOTS } = {}) {
    const dirs = [];
    for (const root of roots) {
        let found;
        try {
            found = run(['query', root, '/s', '/f', 'ZCode', '/d']);
        }
        catch {
            continue; // 没有匹配(reg.exe 退出码 1),或注册表不可用。
        }
        for (const key of registryKeys(found)) {
            let installed;
            try {
                installed = run(['query', key, '/v', 'InstallLocation']);
            }
            catch {
                continue; // 该条目没有 InstallLocation。
            }
            for (const bytes of registryStringValues(installed, 'InstallLocation')) {
                for (const dir of decodeCandidates(bytes)) {
                    if (!dirs.includes(dir) && zcodeCliEntry(dir, exists))
                        dirs.push(dir);
                }
            }
        }
    }
    return dirs;
}

function* installDirCandidates(env, deps) {
    const explicit = nonEmpty(env['ZCODE_WINDOWS_APP_INSTALL_DIR']);
    if (explicit)
        yield explicit;
    yield* registeredZcodeInstallDirs(deps);
    yield* standardInstallDirs(env);
}

/**
 * ZCode 桌面安装目录,按固定顺序解析,只认含 CLI 入口的目录:显式
 * `ZCODE_WINDOWS_APP_INSTALL_DIR` → 卸载注册表登记 → 标准安装位置。
 * 同一进程只解析一次(配置默认值与自举都要用到)。
 *
 * @param env - 读取环境变量的对象。
 * @param deps - 注入点,同 {@link registeredZcodeInstallDirs}。
 * @returns 安装目录,都没有时为 undefined。
 */
export function resolveZcodeInstallDir(env = process.env, deps = {}) {
    const find = source => [...installDirCandidates(source, deps)].find(dir => zcodeCliEntry(dir, deps.exists));
    if (deps !== undefined && 'exists' in deps)
        return find(env);
    if (env !== process.env)
        return find(env);
    installDirCache ??= find(env);
    return installDirCache;
}

/**
 * 桌面升级后遗留的旧运行时快照自愈。
 *
 * `<data>/.zcode/v2/runtime/provider/…` 是桌面端自己维护的缓存:桌面升级后旧版本
 * 目录还在,钉住旧路径的环境变量会让 CLI 拿到过期的供应商表。配置值落在该缓存
 * 里、且存在更新的快照时返回最新快照;指向其他位置(例如安装目录里的正式资源)
 * 的值由操作者负责,原样保留。
 *
 * @param current - 当前配置的内置供应商表路径。
 * @param deps - 注入点:`latest` 返回最新快照路径,`dataRoot` 是 ZCode 数据根。
 * @returns 应改用的路径,无需自愈时为 undefined。
 */
export function refreshedBuiltinConfig(current, { latest = discoverBuiltinConfig, dataRoot = process.env.ZCODE_DATA_BASE_DIR ?? homedir() } = {}) {
    const configured = nonEmpty(current);
    if (configured === undefined)
        return undefined;
    const cacheRoot = join(dataRoot, '.zcode', 'v2', 'runtime', 'provider');
    const normalize = value => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
    if (!normalize(configured).startsWith(normalize(cacheRoot) + (process.platform === 'win32' ? '\\' : '/')))
        return undefined;
    const newest = latest();
    return newest !== undefined && normalize(newest) !== normalize(configured) ? newest : undefined;
}

/** 主入口:幂等地补齐全部环境。在插件 apply 最早期调用一次。 */
export function bootstrapEnvironment(logger) {
    loggerRef = logger ?? null;
    const dshHome = nonEmpty(process.env.DSH_HOME) ?? join(homedir(), '.dsh');
    const zcodeData = nonEmpty(process.env.ZCODE_DATA_BASE_DIR) ?? homedir();
    if (!nonEmpty(process.env.ZCODE_HOME))
        process.env.ZCODE_HOME = join(zcodeData, '.zcode');
    if (!nonEmpty(process.env.ZCODE_DATA_BASE_DIR))
        process.env.ZCODE_DATA_BASE_DIR = zcodeData;
    if (!nonEmpty(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)) {
        const builtin = discoverBuiltinConfig();
        if (builtin) {
            process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
            say('builtin config discovered: ' + builtin);
        }
    }
    else {
        const refreshed = refreshedBuiltinConfig(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
        if (refreshed !== undefined) {
            say('builtin config moved to the active desktop snapshot: ' + refreshed);
            process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = refreshed;
        }
    }
    // PERSONAL 无条件派生覆盖:宿主/注册表给的通常是桌面版个人配置(可能含
    // 指向本地回环桥的 provider),CLI 拿到会把模型请求打回 DSH 形成递归。
    // 派生结果只进本进程环境,注册表与桌面端不受影响。
    {
        const cli = deriveCliProviderConfig(logger);
        if (cli) {
            process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = cli;
            say('cli provider config: ' + cli);
        }
    }
    // 桌面官方管道:DSH 进程环境没有时枚举管道名。配套令牌由宿主显式提供。
    if (!nonEmpty(process.env.ZCODE_OFFICIAL_ENDPOINT)) {
        const pipe = discoverOfficialPipe();
        if (pipe) {
            process.env.ZCODE_OFFICIAL_ENDPOINT = pipe;
            say('official pipe discovered: ' + pipe);
        }
    }
    // ZCode 安装目录(桌面端同款指纹变量):存在则透传给 CLI 的逻辑在 passEnv。
    if (!nonEmpty(process.env.ZCODE_WINDOWS_APP_INSTALL_DIR)) {
        const dir = resolveZcodeInstallDir();
        if (dir) {
            process.env.ZCODE_WINDOWS_APP_INSTALL_DIR = dir;
            say('install dir discovered: ' + dir);
        }
    }
    // 客户端版本指纹(2026-11-18):CLI 以 ZCODE_APP_VERSION 构造 x-zcode-app-version,
    // 缺失时回退 bundle 构建版本号,被 zcode.z.ai 以 3012 拒绝。桌面注入的值优先,
    // 只在宿主环境缺失时按活跃快照推导。
    if (!nonEmpty(process.env.ZCODE_APP_VERSION)) {
        const appVersion = discoverAppVersion();
        if (appVersion) {
            process.env.ZCODE_APP_VERSION = appVersion;
            say('app version derived from active snapshot: ' + appVersion);
        }
    }
    return {
        dshHome,
        zcodeData: process.env.ZCODE_DATA_BASE_DIR,
        hasPipe: nonEmpty(process.env.ZCODE_OFFICIAL_ENDPOINT) !== undefined,
    };
}
