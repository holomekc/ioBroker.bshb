"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ObjectCache = void 0;
/**
 * All objects of this adapter instance, loaded once per detection run, so that handlers do not need one database
 * read per object. Keys are ids without namespace (as used by setObject/getObject of the adapter).
 */
class ObjectCache {
    objects = new Map();
    _loaded = false;
    get loaded() {
        return this._loaded;
    }
    async load(adapter) {
        const prefix = `${adapter.namespace}.`;
        const all = await adapter.getAdapterObjectsAsync();
        this.objects.clear();
        for (const [id, obj] of Object.entries(all)) {
            this.objects.set(id.startsWith(prefix) ? id.substring(prefix.length) : id, obj);
        }
        this._loaded = true;
    }
    get(id) {
        return this.objects.get(id);
    }
    has(id) {
        return this.objects.has(id);
    }
    set(id, obj) {
        this.objects.set(id, obj);
    }
    delete(id) {
        this.objects.delete(id);
    }
    /** ids of all objects below the given id (children, grandchildren, ...) */
    idsBelow(id) {
        const prefix = `${id}.`;
        return [...this.objects.keys()].filter(key => key.startsWith(prefix));
    }
}
exports.ObjectCache = ObjectCache;
//# sourceMappingURL=object-cache.js.map