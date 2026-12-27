"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isPlainTextPassword = void 0;
const AES_PREFIX = '$/aes-192-cbc:';
/** js-controller encrypts with AES if the system secret looks like this, otherwise with a simple XOR. */
const AES_SECRET = /^[0-9a-f]{48}$/;
const hasControlCharacter = (value) => [...value].some(c => c < ' ' || c === '\x7f');
/**
 * Versions before 0.7.1 stored the system password in plain text. js-controller does not encrypt existing values on
 * update, but decrypts them on start, so the password in the adapter configuration is garbage then.
 *
 * With an old system secret (XOR) encrypted values have no marker. There a value only counts as plain text if
 * decrypting it results in control characters, which are not part of a password.
 *
 * @param stored
 *        value of the instance object
 * @param loaded
 *        value after js-controller decrypted it
 * @param secret
 *        system secret
 * @returns true if the stored value was never encrypted
 */
const isPlainTextPassword = (stored, loaded, secret) => {
    if (typeof stored !== 'string' || !stored || stored.startsWith(AES_PREFIX)) {
        return false;
    }
    return (typeof secret === 'string' && AES_SECRET.test(secret)) || hasControlCharacter(loaded);
};
exports.isPlainTextPassword = isPlainTextPassword;
//# sourceMappingURL=system-password.js.map