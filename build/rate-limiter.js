"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeRateLimit = exports.rateLimit = exports.DEFAULT_RATE_LIMIT = void 0;
const rxjs_1 = require("rxjs");
exports.DEFAULT_RATE_LIMIT = 1000;
/**
 * Emit values in order with at least `interval` ms between two emissions. Bursts are spread out, not only delayed.
 *
 * @param interval
 *        minimal time between two emissions in ms. 0 disables the limit.
 * @param bshb
 *        adapter (logging)
 */
const rateLimit = (interval, bshb) => {
    let last = -Infinity;
    return (0, rxjs_1.concatMap)((v) => {
        if (interval <= 0) {
            return (0, rxjs_1.of)(v);
        }
        const wait = Math.max(0, last + interval - Date.now());
        if (wait > 0) {
            bshb.log.silly(`delay request due to rate limit for ${wait} ms.`);
        }
        return (wait > 0 ? (0, rxjs_1.of)(v).pipe((0, rxjs_1.delay)(wait)) : (0, rxjs_1.of)(v)).pipe((0, rxjs_1.tap)(() => (last = Date.now())));
    });
};
exports.rateLimit = rateLimit;
/**
 * Rate limit from configuration: numbers or numeric strings (old configurations) greater than 0, otherwise the
 * default.
 *
 * @param value
 *        configured value
 */
const normalizeRateLimit = (value) => {
    const parsed = typeof value === 'string' ? parseInt(value, 10) : typeof value === 'number' ? value : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : exports.DEFAULT_RATE_LIMIT;
};
exports.normalizeRateLimit = normalizeRateLimit;
//# sourceMappingURL=rate-limiter.js.map