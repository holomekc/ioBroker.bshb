/**
 * All objects of this adapter instance, loaded once per detection run, so that handlers do not need one database
 * read per object. Keys are ids without namespace (as used by setObject/getObject of the adapter).
 */
export class ObjectCache {
  private objects = new Map<string, ioBroker.Object>();
  private _loaded = false;

  get loaded(): boolean {
    return this._loaded;
  }

  async load(adapter: Pick<ioBroker.Adapter, 'namespace' | 'getAdapterObjectsAsync'>): Promise<void> {
    const prefix = `${adapter.namespace}.`;
    const all = await adapter.getAdapterObjectsAsync();
    this.objects.clear();
    for (const [id, obj] of Object.entries(all)) {
      this.objects.set(id.startsWith(prefix) ? id.substring(prefix.length) : id, obj as ioBroker.Object);
    }
    this._loaded = true;
  }

  get(id: string): ioBroker.Object | undefined {
    return this.objects.get(id);
  }

  has(id: string): boolean {
    return this.objects.has(id);
  }

  set(id: string, obj: ioBroker.Object | ioBroker.SettableObject): void {
    this.objects.set(id, obj as ioBroker.Object);
  }

  delete(id: string): void {
    this.objects.delete(id);
  }

  /** ids of all objects below the given id (children, grandchildren, ...) */
  idsBelow(id: string): string[] {
    const prefix = `${id}.`;
    return [...this.objects.keys()].filter(key => key.startsWith(prefix));
  }
}
