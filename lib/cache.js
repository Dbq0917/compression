'use strict'

/**
 * Bounded LRU cache of compressed response bodies.
 *
 * Entries are keyed by the request URL plus the negotiated content coding and
 * the response validator (ETag or Last-Modified), so a changed body always
 * produces a different key. The total size of every stored payload is kept at
 * or below `maxBytes` by evicting the least-recently-used entries.
 *
 * @private
 */

/**
 * Create a new response cache.
 *
 * @param {number} [maxBytes] maximum total payload bytes (0 disables caching)
 * @public
 */
function ResponseCache (maxBytes) {
  this.maxBytes = maxBytes || 0
  this.size = 0
  this.map = new Map()
}

/**
 * Look up a cached entry and mark it as most-recently-used.
 *
 * @param {string} key
 * @returns {object|null} the stored entry, or null when absent
 * @public
 */
ResponseCache.prototype.get = function get (key) {
  var entry = this.map.get(key)

  if (entry === undefined) {
    return null
  }

  // re-insert so Map iteration order reflects LRU order
  this.map.delete(key)
  this.map.set(key, entry)

  return entry
}

/**
 * Store a fully compressed response, evicting least-recently-used entries
 * until the byte budget is respected again.
 *
 * Entries larger than the whole budget are not stored; otherwise the new
 * entry is always retained after eviction.
 *
 * @param {string} key
 * @param {object} entry `{ body, headers }` produced by the middleware
 * @public
 */
ResponseCache.prototype.set = function set (key, entry) {
  if (this.maxBytes === 0 || entry.body.length > this.maxBytes) {
    return
  }

  var existing = this.map.get(key)
  if (existing !== undefined) {
    this.size -= existing.body.length
    this.map.delete(key)
  }

  this.map.set(key, entry)
  this.size += entry.body.length

  while (this.size > this.maxBytes) {
    var oldestKey = this.map.keys().next().value
    // never evict the entry that was just inserted
    if (oldestKey === key) {
      break
    }
    var oldest = this.map.get(oldestKey)
    this.size -= oldest.body.length
    this.map.delete(oldestKey)
  }
}

/**
 * Remove every cached entry and reset the tracked size.
 *
 * @public
 */
ResponseCache.prototype.reset = function reset () {
  this.map.clear()
  this.size = 0
}

module.exports = ResponseCache
