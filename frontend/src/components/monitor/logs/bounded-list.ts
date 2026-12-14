/**
 * Queue with a fixed capacity. Removing from the front costs O(1), and the backing array is compacted from time to
 * time, so a view that receives lines for hours holds at most `capacity` entries.
 * @module
 */

const COMPACT_THRESHOLD = 1_024

/** First in first out list that never holds more than its capacity. */
export class BoundedList<T> {
    private items: T[] = []
    private head = 0

    /** @param capacity Most items the list holds. */
    constructor(readonly capacity: number) {}

    /** Number of items held. */
    get length(): number {
        return this.items.length - this.head
    }

    /** The oldest item, or `undefined` when the list is empty. */
    get first(): T | undefined {
        return this.items[this.head]
    }

    /** The newest item, or `undefined` when the list is empty. */
    get last(): T | undefined {
        return this.length > 0 ? this.items[this.items.length - 1] : undefined
    }

    /**
     * The item at a position counted from the oldest.
     * @param index Position, starting at 0.
     */
    at(index: number): T | undefined {
        return index >= 0 && index < this.length ? this.items[this.head + index] : undefined
    }

    /**
     * Adds an item at the end. When the list is full, the oldest item leaves.
     * @param item Item to add.
     * @returns The item that left, if any.
     */
    push(item: T): T | undefined {
        this.items.push(item)
        return this.length > this.capacity ? this.shift() : undefined
    }

    /** Removes and returns the oldest item. */
    shift(): T | undefined {
        if (this.length === 0) return undefined
        const item = this.items[this.head]
        this.head++
        if (this.head >= COMPACT_THRESHOLD && this.head * 2 >= this.items.length) {
            this.items = this.items.slice(this.head)
            this.head = 0
        }
        return item
    }

    /** Copies the items, oldest first. */
    toArray(): T[] {
        return this.items.slice(this.head)
    }

    /** Removes every item. */
    clear(): void {
        this.items = []
        this.head = 0
    }
}
