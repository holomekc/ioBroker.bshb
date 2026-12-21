"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensureObject = void 0;
const rxjs_1 = require("rxjs");
/**
 * Creates the object if it does not exist yet, asking the object cache first so that known objects cost no database
 * read. Emits true if the object was created.
 *
 * @param handler handler which creates the object
 * @param cache shared object cache of the adapter
 * @param id object id without namespace
 * @param obj object to create
 */
const ensureObject = (handler, cache, id, obj) => {
    if (cache.loaded && cache.has(id)) {
        return (0, rxjs_1.of)(false);
    }
    return handler.setObjectNotExistsAsync(id, obj).pipe((0, rxjs_1.tap)(() => cache.set(id, obj)), (0, rxjs_1.map)(result => !!result?._bshbCreated));
};
exports.ensureObject = ensureObject;
//# sourceMappingURL=ensure-object.js.map