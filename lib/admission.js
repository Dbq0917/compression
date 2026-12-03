'use strict'

/**
 * Cache admission rules and cache-key construction.
 *
 * A response is only cacheable when it carries a validator (ETag or
 * Last-Modified), is not private, and does not set a Cookie. The key embeds
 * the negotiated coding and the validator so a changed body never reuses an
 * old cached payload.
 *
 * @private
 */

var privateDirectiveRegExp = /(?:^|,)\s*private\s*(?:,|$)/i

/**
 * Read the response validator used for the cache key.
 *
 * ETag takes precedence over Last-Modified.
 *
 * @param {object} res
 * @returns {string|null} the validator value, or null when none is present
 * @private
 */
function getValidator (res) {
  var etag = res.getHeader('ETag')
  if (etag) {
    return 'etag:' + etag
  }

  var lastModified = res.getHeader('Last-Modified')
  if (lastModified) {
    return 'lm:' + lastModified
  }

  return null
}

/**
 * Determine whether a response may be stored in the compressed cache.
 *
 * @param {object} req
 * @param {object} res
 * @returns {boolean}
 * @public
 */
function isCacheable (req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false
  }

  if (!getValidator(res)) {
    return false
  }

  var cacheControl = res.getHeader('Cache-Control')
  if (cacheControl && privateDirectiveRegExp.test(cacheControl)) {
    return false
  }

  if (res.getHeader('Set-Cookie')) {
    return false
  }

  return true
}

/**
 * Build the cache key for a response.
 *
 * The key includes the request URL, the negotiated content coding and the
 * response validator, so distinct encodings or changed bodies never alias the
 * same entry. Returns null when the response is not cacheable.
 *
 * @param {object} req
 * @param {object} res
 * @param {string} method negotiated content coding (gzip, deflate, br)
 * @returns {string|null}
 * @public
 */
function cacheKey (req, res, method) {
  if (!isCacheable(req, res)) {
    return null
  }

  return req.method + ' ' + req.url + ' | ' + method + ' | ' + getValidator(res)
}

module.exports = {
  isCacheable: isCacheable,
  cacheKey: cacheKey
}
