/**
 * Unified VoIP logger helper.
 * Routes VoIP logs through the configured socket/client logger (e.g. Pino)
 * or silences them completely when logger.level === "silent" or enableLogs === false.
 */

const NOOP = () => {};

export const SILENT_VOIP_LOGGER = Object.freeze({
    trace: NOOP,
    debug: NOOP,
    info: NOOP,
    log: NOOP,
    warn: NOOP,
    error: NOOP,
    assert: NOOP,
    dir: NOOP,
    time: NOOP,
    timeEnd: NOOP,
    group: NOOP,
    groupEnd: NOOP,
});

const wrapLoggerFn = (target, method) => {
    const fn = target?.[method];
    if (typeof fn !== "function") return NOOP;
    return (...args) => {
        if (args.length === 0) return;
        if (args.length === 1) {
            fn.call(target, args[0]);
            return;
        }
        if (args.length === 2 && typeof args[0] === "string") {
            const second = args[1];
            if (second instanceof Error) {
                fn.call(target, { err: second }, args[0]);
                return;
            }
            if (second && typeof second === "object") {
                fn.call(target, second, args[0]);
                return;
            }
            fn.call(target, `${args[0]} ${second}`);
            return;
        }
        const formatted = args
            .map((a) => {
                if (a instanceof Error) return a.stack || a.message;
                if (a && typeof a === "object") {
                    try {
                        return JSON.stringify(a);
                    } catch {
                        return String(a);
                    }
                }
                return String(a);
            })
            .join(" ");
        fn.call(target, formatted);
    };
};

/**
 * Creates a logger facade and boolean `enabled` flag from VoIP options.
 * @param {object} [options]
 * @param {any} [options.logger] - Pino-compatible or console-like logger
 * @param {boolean} [options.enableLogs] - Explicit override to enable/disable logs
 * @param {string} [scope] - Optional child class/component name
 * @returns {{ enabled: boolean, log: typeof SILENT_VOIP_LOGGER }}
 */
export function createVoipLogger(options = {}, scope = "voip") {
    const explicitEnable = options?.enableLogs;
    const baseLogger = options?.logger;

    // 1. Explicitly disabled
    if (explicitEnable === false) {
        return { enabled: false, log: SILENT_VOIP_LOGGER };
    }

    // 2. Explicitly enabled: always emit VoIP logs to console (even if parent logger is level: "error" or "silent")
    if (explicitEnable === true) {
        return {
            enabled: true,
            log: {
                trace: (...args) => console.debug(...args),
                debug: (...args) => console.debug(...args),
                info: (...args) => console.log(...args),
                log: (...args) => console.log(...args),
                warn: (...args) => console.warn(...args),
                error: (...args) => console.error(...args),
                assert: (...args) => console.assert(...args),
                dir: (...args) => console.dir(...args),
                time: (...args) => console.time(...args),
                timeEnd: (...args) => console.timeEnd(...args),
                group: (...args) => console.group(...args),
                groupEnd: (...args) => console.groupEnd(...args),
            },
        };
    }

    // 3. Configured logger is silent
    if (baseLogger && baseLogger.level === "silent") {
        return { enabled: false, log: SILENT_VOIP_LOGGER };
    }

    // 4. Configured logger is active (respects its configured level dynamically)
    if (baseLogger && baseLogger.level !== "silent") {
        const target = typeof baseLogger.child === "function"
            ? baseLogger.child({ class: scope })
            : baseLogger;
        const debugOrInfo = typeof target.debug === "function" ? "debug" : "info";
        return {
            enabled: true,
            log: {
                trace: wrapLoggerFn(target, "trace"),
                debug: wrapLoggerFn(target, "debug"),
                info: wrapLoggerFn(target, "info"),
                log: wrapLoggerFn(target, debugOrInfo),
                warn: wrapLoggerFn(target, "warn"),
                error: wrapLoggerFn(target, "error"),
                assert: NOOP,
                dir: NOOP,
                time: NOOP,
                timeEnd: NOOP,
                group: NOOP,
                groupEnd: NOOP,
            },
        };
    }

    // 5. Default fallback: silent
    return { enabled: false, log: SILENT_VOIP_LOGGER };
}
